package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestRegistryTestGameMatchesPC(t *testing.T) {
	for _, tc := range []struct {
		id, fields string
		want       bool
	}{
		{"ordinary", `,"test":true`, true},
		{"ordinary", `,"category":"test"`, true},
		{"ordinary", `,"tags":["normal","test"]`, true},
		{"ordinary", `,"manifest":{"test":true}`, true},
		{"ordinary", `,"manifest":{"category":"test"}`, true},
		{"ordinary", `,"manifest":{"tags":["test"]},"test":false`, true},
		{"ordinary", `,"manifest":{"test":"true","category":"TEST","tags":"test"},"test":1`, false},
		{"ordinary", `,"manifest":{"tags":[{"label":"test"}]},"category":[]`, false},
		{"device-control", "", true},
		{"QA-demo", "", true},
		{"zZ-demo", "", true},
		{"ordinary", `,"title":"心率联调"`, true},
		{"ordinary", `,"title":"新游戏（测试）"`, true},
		{"ordinary", `,"title":"新游戏(测试)"`, true},
		{"ordinary", `,"title":"新游戏测试版"`, true},
		{"ordinary", `,"name":"Game qA v2"`, true},
		{"ordinary", `,"title":"打字速度测试"`, false},
		{"ordinary", `,"title":"Aqua"`, false},
	} {
		t.Run(tc.id+tc.fields, func(t *testing.T) {
			entry, rowTest, title, err := decodeRegistryEntry(fmt.Sprintf(`{"id":%q%s}`, tc.id, tc.fields))
			if err != nil {
				t.Fatal(err)
			}
			entry.setRegistryMetadata(false, rowTest, title)
			if entry.Test != tc.want {
				t.Fatalf("test = %v, want %v", entry.Test, tc.want)
			}
		})
	}
}

func TestOfficialPublisherConfigUsesExactAccountIDs(t *testing.T) {
	t.Setenv("GAME_PLATFORM_OFFICIAL_PUBLISHER_IDS", " team-mobile-id , , Team-Other ")
	config, err := loadConfig()
	if err != nil || !slices.Equal(config.OfficialPublisherIDs, []string{"team-mobile-id", "Team-Other"}) {
		t.Fatalf("unexpected publisher config: %q, %v", config.OfficialPublisherIDs, err)
	}
	app := &App{config: config}
	if !app.isOfficialPublisher("Team-Other", true) || app.isOfficialPublisher("team-other", true) {
		t.Fatal("trusted publisher ID must match exactly")
	}
}

func TestRegistryLegacyImportKeepsTestMarkersButNotOfficialClaims(t *testing.T) {
	app := payoutTestApp(t)
	ctx := context.Background()
	legacy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, `{"schemaVersion":2,"games":[{
			"id":"legacy-game","version":"1.0.0","path":"games/legacy-game/index.html","packageSha256":"12345678",
			"source":"online","category":"test","official":true,
			"manifest":{"official":true,"releaseNotes":"legacy notes"}
		}]}`)
	}))
	t.Cleanup(legacy.Close)
	app.config.ExistingRegistryURL = legacy.URL
	count, err := app.importExistingRegistry(ctx)
	if err != nil || count != 1 {
		t.Fatalf("imported %d entries: %v", count, err)
	}
	if got := registryEntryOf(t, app, "legacy-game"); got.Official || !got.Test || got.ReleaseNotes != "legacy notes" {
		t.Fatalf("unexpected imported entry: %#v", got)
	}
}

func TestRegistryRebuildDerivesMetadataFromServer(t *testing.T) {
	app := payoutTestApp(t)
	ctx := context.Background()
	insertOfficialRelease(t, app, "device-control", "1.0.0")
	insertOfficialRelease(t, app, "legacy-community", "1.0.0")
	if _, err := app.db.Exec(`UPDATE releases SET entry_json=json_set(entry_json, '$.source', 'online', '$.official', json('true')) WHERE game_id='legacy-community'`); err != nil {
		t.Fatal(err)
	}
	admin := testIdentity(t, app, "admin", "admin@example.com", "admin")
	author := testIdentity(t, app, "author", "author@example.com", "author")
	entry, err := publishTestGameAs(t, app, author, admin, "UnderSilicon", "community-game", "1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	// Simulate a stored legacy row with both top-level and author-supplied claims.
	if _, err := app.db.Exec(`UPDATE releases SET entry_json=json_set(entry_json,
		'$.official',json('true'), '$.manifest.official',json('true'), '$.manifest.test',json('true'),
		'$.manifest.releaseNotes','new release', '$.manifest.minClientVersion','2.4.0', '$.releaseNotes','stale') WHERE game_id=?`, entry.ID); err != nil {
		t.Fatal(err)
	}
	if err := app.rebuildRegistry(ctx); err != nil {
		t.Fatal(err)
	}
	got := registryEntryOf(t, app, entry.ID)
	if got.Official || !got.Test || got.ReleaseNotes != "new release" || got.MinClientVersion != "2.4.0" || got.PackageSHA256 != entry.PackageSHA256 {
		t.Fatalf("unexpected rebuilt entry: %#v", got)
	}
	if _, claimed := got.Manifest["official"]; claimed {
		t.Fatal("registry manifest echoed the official claim")
	}
	if got := registryEntryOf(t, app, "device-control"); !got.Official || !got.Test {
		t.Fatalf("expected built-in test entry, got %#v", got)
	}
	if got := registryEntryOf(t, app, "legacy-community"); got.Official || got.Test {
		t.Fatalf("unconfirmed legacy import gained official/test status: %#v", got)
	}
	body, err := app.store.Get(ctx, "registry.json", 128*1024)
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		SchemaVersion int
		Games         []map[string]any
	}
	if err := json.Unmarshal(body, &doc); err != nil || doc.SchemaVersion != 2 {
		t.Fatalf("registry must stay v2: %v, %s", err, body)
	}
	for _, row := range doc.Games {
		for _, key := range []string{"official", "test"} {
			if _, ok := row[key].(bool); !ok {
				t.Fatalf("%v: missing boolean %s", row["id"], key)
			}
		}
		if row["id"] == "legacy-community" && (row["releaseNotes"] != nil || row["minClientVersion"] != nil) {
			t.Fatalf("unexpected optional metadata: %#v", row)
		}
	}
}

func TestLegacyBundledReleaseIsDigestPinned(t *testing.T) {
	entry := RegistryEntry{ID: "heart-rate-trainer", Version: "1.0.0", PackageSHA256: "1cac2cfd13e77a0c7a563f0feccaf1556b666042f37587a398f079c018658d49"}
	if !verifiedBundledRelease(entry, gameIDOwnership{}) || verifiedBundledRelease(entry, gameIDOwnership{Assigned: true}) {
		t.Fatal("incorrect historical release classification")
	}
	entry.PackageSHA256 = "different"
	if verifiedBundledRelease(entry, gameIDOwnership{}) {
		t.Fatal("unexpected trust for replacement package")
	}
}

func TestRegistryTrustsOnlyOfficialFirstPublisher(t *testing.T) {
	app := payoutTestApp(t)
	ctx := context.Background()
	trusted := testIdentity(t, app, "team-mobile-id", "team@example.com", "admin")
	admin := testIdentity(t, app, "moderator", "mod@example.com", "admin")
	author := testIdentity(t, app, "author", "author@example.com", "author")
	app.config.OfficialPublisherIDs = []string{trusted.ID, author.ID}
	for _, tc := range []struct {
		gameID   string
		creator  User
		official bool
	}{
		{"native-official", trusted, true},
		{"admin-only", admin, false},
		{"non-admin", author, false},
	} {
		entry, err := publishTestGameAs(t, app, tc.creator, trusted, "UnderSilicon", tc.gameID, "1.0.0")
		if err != nil {
			t.Fatal(err)
		}
		if got := registryEntryOf(t, app, tc.gameID); entry.Official != tc.official || got.Official != tc.official || got.Source != "community" {
			t.Fatalf("%s: response official=%v, registry official=%v, source=%q", tc.gameID, entry.Official, got.Official, got.Source)
		}
	}
	if _, err := publishZip(t, app, trusted, trusted, "admin-only", "1.1.0"); err != nil {
		t.Fatal(err)
	}
	if registryEntryOf(t, app, "admin-only").Official {
		t.Fatal("official publisher's later update promoted a community game")
	}
	if _, err := publishZip(t, app, admin, admin, "native-official", "1.1.0"); err != nil {
		t.Fatal(err)
	}
	if !registryEntryOf(t, app, "native-official").Official {
		t.Fatal("admin update changed the trusted origin")
	}
	if _, err := app.setGameOwner(ctx, "native-official", author.ID, "Assigned", admin.ID); err != nil {
		t.Fatal(err)
	}
	if registryEntryOf(t, app, "native-official").Official {
		t.Fatal("explicit assignment did not refresh the registry")
	}
	if err := app.removeGameOwner(ctx, "native-official"); err != nil {
		t.Fatal(err)
	}
	if !registryEntryOf(t, app, "native-official").Official {
		t.Fatal("assignment removal did not restore registry provenance")
	}
	owner, err := app.gameOwner(ctx, app.db, "native-official")
	if err != nil || owner.AuthorID != trusted.ID {
		t.Fatalf("registry metadata changed payout ownership: %#v, %v", owner, err)
	}
	app.config.OfficialPublisherIDs = nil
	if _, err := publishZip(t, app, trusted, admin, "historical-team", "1.0.0"); err != nil {
		t.Fatal(err)
	}
	if registryEntryOf(t, app, "native-official").Official || registryEntryOf(t, app, "historical-team").Official {
		t.Fatal("unconfigured publisher was trusted")
	}
	app.config.OfficialPublisherIDs = []string{trusted.ID}
	if err := app.rebuildRegistry(ctx); err != nil {
		t.Fatal(err)
	}
	if !registryEntryOf(t, app, "historical-team").Official {
		t.Fatal("rebuild did not backfill a historical release from the verified publisher")
	}
}

func TestRemovingOwnerDoesNotPromoteTheirRelease(t *testing.T) {
	app := payoutTestApp(t)
	ctx := context.Background()
	admin := testIdentity(t, app, "moderator", "moderator@example.com", "admin")
	author := testIdentity(t, app, "user", "author@example.com", "author")
	insertOfficialRelease(t, app, "assigned", "1.0.0")
	if _, err := app.setGameOwner(ctx, "assigned", author.ID, "user", admin.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := publishZip(t, app, author, admin, "assigned", "1.1.0"); err != nil {
		t.Fatal(err)
	}
	if err := app.removeGameOwner(ctx, "assigned"); err != nil {
		t.Fatal(err)
	}
	if registryEntryOf(t, app, "assigned").Official {
		t.Fatal("reassignment must not promote existing third-party code")
	}
}

func TestOwnerChangeReportsCommittedStateOnRegistryFailure(t *testing.T) {
	app := payoutTestApp(t)
	ctx := context.Background()
	insertOfficialRelease(t, app, "imported", "1.0.0")
	admin := testIdentity(t, app, "moderator", "mod@example.com", "admin")
	author := testIdentity(t, app, "author", "author@example.com", "author")
	store := app.store
	app.store = &failPublicationStore{ObjectStore: store}
	if _, err := app.setGameOwner(ctx, "imported", author.ID, "Assigned", admin.ID); err == nil || !strings.Contains(err.Error(), "归属已保存") {
		t.Fatalf("assignment must report partial success: %v", err)
	}
	if got, err := loadAssignedOwner(ctx, app.db, "imported"); err != nil || got.AuthorID != author.ID {
		t.Fatalf("assignment was not committed: %#v, %v", got, err)
	}
	if err := app.removeGameOwner(ctx, "imported"); err == nil || !strings.Contains(err.Error(), "归属已撤销") {
		t.Fatalf("removal must report partial success: %v", err)
	}
	app.store = store
	if err := app.rebuildRegistry(ctx); err != nil {
		t.Fatal(err)
	}
	if !registryEntryOf(t, app, "imported").Official {
		t.Fatal("manual rebuild did not repair the committed removal")
	}
}
