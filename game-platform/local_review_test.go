package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func reviewTestApp(t *testing.T) *App {
	t.Helper()
	app, err := newApp(testConfig(t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = app.close() })
	return app
}

func reviewCall(h http.Handler, body, origin string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/review", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestReviewStorageErrorDoesNotEchoOSSBody(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "<AccessKeyId>private</AccessKeyId>", http.StatusForbidden)
	}))
	defer srv.Close()
	req, err := http.NewRequest(http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	store := &ossStore{client: srv.Client()}
	if _, err := store.execute(req); err == nil || err.Error() != "OSS GET failed: HTTP 403" {
		t.Fatal(err)
	}
}

func TestReviewIsNotPublicOrAUser(t *testing.T) {
	app := reviewTestApp(t)
	body := `{"action":"pending"}`
	if w := reviewCall(app.routes(), body, ""); w.Code != 404 {
		t.Fatalf("public status %d", w.Code)
	}
	private := http.HandlerFunc(app.localReview)
	if w := reviewCall(private, body, "https://game.undersilicon.cn"); w.Code != 404 {
		t.Fatal(w.Code)
	}
	for _, bad := range []string{`{"action":"pending","role":"admin"}`, body + body, `{"action":"payout"}`, `{"action":"publish","apply":true}`, `{"action":"rebuild"}`} {
		if w := reviewCall(private, bad, ""); w.Code < 400 {
			t.Fatalf("accepted %s", bad)
		}
	}
	if w := reviewCall(private, body, ""); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	var n int
	if err := app.db.QueryRow("SELECT count(*) FROM identities").Scan(&n); err != nil || n != 0 {
		t.Fatal("read created identity")
	}
	for _, actor := range []string{reviewActor, reviewCommunityActor} {
		if err := app.syncIdentity(context.Background(), User{ID: actor, Email: "user@example.com"}); err == nil {
			t.Fatal("reserved id accepted", actor)
		}
	}
}

func TestReviewPinsArchiveAndRecordsActor(t *testing.T) {
	app := reviewTestApp(t)
	ctx := context.Background()
	author := testIdentity(t, app, "author", "user@example.com", "author")
	s := pendingZipSubmission(t, app, author, "demo", "1.0.1")
	src := gameZIP(t, "demo", "1.0.1")
	pin := reviewPin{"demo", "1.0.1", sha256Hex(src)}
	h := http.HandlerFunc(app.localReview)
	w := reviewCall(h, `{"action":"inspect","id":"`+s.ID+`"}`, "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), pin.SHA256) || strings.Contains(w.Body.String(), "user@example.com") {
		t.Fatal(w.Body.String())
	}
	source, err := app.runReview(ctx, reviewRequest{Action: "source", ID: s.ID, reviewPin: pin})
	if err != nil || !bytes.Equal(source.(map[string]any)["archive"].([]byte), src) {
		t.Fatal("source not verified", err)
	}
	r := reviewRequest{Action: "publish", ID: s.ID, Revision: reviewRevision(s), reviewPin: pin}
	if _, err := app.runReview(ctx, r); err == nil {
		t.Fatal("missing apply")
	}
	r.Apply = true
	for _, bad := range []reviewPin{{"other", pin.Version, pin.SHA256}, {pin.GameID, "2.0.0", pin.SHA256}, {pin.GameID, pin.Version, strings.Repeat("0", 64)}} {
		copyReq := r
		copyReq.reviewPin = bad
		if _, err := app.runReview(ctx, copyReq); err == nil {
			t.Fatal("accepted wrong pin")
		}
	}
	if err := app.store.Put(ctx, s.ZipKey, gameZIP(t, "demo", "1.0.2"), "application/zip"); err != nil {
		t.Fatal(err)
	}
	if _, err := app.runReview(ctx, r); err == nil {
		t.Fatal("published changed source")
	}
	if _, err := app.store.Head(ctx, "registry.json"); err == nil {
		t.Fatal("registry written on failure")
	}
	if err := app.store.Put(ctx, s.ZipKey, src, "application/zip"); err != nil {
		t.Fatal(err)
	}
	body, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	if w := reviewCall(h, string(body), ""); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	published, err := app.submissionByID(ctx, s.ID)
	if err != nil || published.Status != "published" || published.ReviewedBy != reviewActor || published.UserID != author.ID {
		t.Fatal(published, err)
	}
	if _, err := app.runReview(ctx, r); err == nil {
		t.Fatal("published twice")
	}
	if _, err := app.runReview(ctx, reviewRequest{Action: "source", ID: s.ID, reviewPin: pin}); err == nil {
		t.Fatal("non-pending source exposed")
	}
}

func TestStageOnlyHigherOfficialVersion(t *testing.T) {
	app := reviewTestApp(t)
	ctx := context.Background()
	insertOfficialRelease(t, app, "official-game", "1.0.0")
	stage := func(id, version string) reviewRequest {
		src := gameZIP(t, id, version)
		return reviewRequest{Action: "stage", Apply: true, reviewPin: reviewPin{id, version, sha256Hex(src)}, Archive: src}
	}
	for _, bad := range []reviewRequest{stage("new-game", "1.0.0"), stage("official-game", "1.0.0"), stage("official-game", "0.9.0")} {
		if _, err := app.runReview(ctx, bad); err == nil {
			t.Fatal("unsafe stage")
		}
	}
	r := stage("official-game", "1.0.1")
	out, err := app.runReview(ctx, r)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := app.runReview(ctx, r); err == nil {
		t.Fatal("duplicate stage")
	}
	id := out.(map[string]string)["id"]
	s, err := app.submissionByID(ctx, id)
	if err != nil || s.Status != "pending" || !s.AuthorIsAdmin {
		t.Fatal(s, err)
	}
	if _, err := app.store.Head(ctx, "registry.json"); err == nil {
		t.Fatal("stage published without approval")
	}
	if err := app.store.Put(ctx, s.ZipKey, gameZIP(t, "official-game", "1.0.2"), "application/zip"); err != nil {
		t.Fatal(err)
	}
	admin := testIdentity(t, app, "admin", "admin@example.com", "admin")
	if _, err := app.publishSubmission(ctx, s, admin); err == nil || !strings.Contains(err.Error(), "changed since staging") {
		t.Fatal("web published modified official archive", err)
	}
	if err := app.store.Put(ctx, s.ZipKey, r.Archive, "application/zip"); err != nil {
		t.Fatal(err)
	}
	if _, err := app.runReview(ctx, reviewRequest{ID: id, Revision: reviewRevision(s), Action: "publish", Apply: true, reviewPin: r.reviewPin}); err != nil {
		t.Fatal(err)
	}
	entries, err := app.activeEntries(ctx)
	if err != nil || len(entries) != 1 || entries[0].Version != "1.0.1" || entries[0].Source != "builtin" {
		t.Fatal(entries, err)
	}
	owner, err := loadGameIDOwnership(ctx, app.db, "official-game")
	if err != nil || !owner.Official || owner.OwnerAuthorID != "" {
		t.Fatal(owner, err)
	}
}

func TestReviewCannotTakeOwnershipOrPublishAfterRejection(t *testing.T) {
	app := reviewTestApp(t)
	ctx := context.Background()
	author := testIdentity(t, app, "author", "user@example.com", "author")
	insertOfficialRelease(t, app, "official-game", "1.0.0")
	s := pendingZipSubmission(t, app, author, "official-game", "2.0.0")
	pin := reviewPin{"official-game", "2.0.0", sha256Hex(gameZIP(t, "official-game", "2.0.0"))}
	r := reviewRequest{ID: s.ID, Revision: reviewRevision(s), Action: "publish", Apply: true, reviewPin: pin}
	if _, err := app.runReview(ctx, r); err == nil {
		t.Fatal("ordinary submission overwrote official id")
	}
	r.Action = "changes_requested"
	if _, err := app.runReview(ctx, r); err == nil {
		t.Fatal("missing reason")
	}
	r.Note = "Please use your own ID."
	if _, err := app.runReview(ctx, r); err != nil {
		t.Fatal(err)
	}
	if _, err := app.publishChecked(ctx, s, reviewActor, &pin); err == nil {
		t.Fatal("stale pending status accepted")
	}
	if _, err := app.db.Exec(`UPDATE submissions SET status='pending',author_name='Changed',updated_at=updated_at+1 WHERE id=?`, s.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := app.runReview(ctx, r); err == nil || !strings.Contains(err.Error(), "revision mismatch") {
		t.Fatal("stale approval on resubmission", err)
	}
}

type failPublicationStore struct {
	ObjectStore
	puts int
}

func (s *failPublicationStore) Put(context.Context, string, []byte, string) error {
	s.puts++
	return context.Canceled
}

func TestReviewRequiresCommittedApprovalBeforeUpload(t *testing.T) {
	app := reviewTestApp(t)
	ctx := context.Background()
	admin := testIdentity(t, app, "admin", "admin@example.com", "admin")
	s := pendingZipSubmission(t, app, admin, "demo", "1.0.1")
	store := &failPublicationStore{ObjectStore: app.store}
	app.store = store
	if _, err := app.db.Exec(`CREATE TRIGGER block_insert BEFORE INSERT ON publication_approvals BEGIN SELECT RAISE(ABORT,'blocked'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := app.publishSubmission(ctx, s, admin); err == nil || store.puts != 0 {
		t.Fatal("upload before approval", err)
	}
	if _, err := app.db.Exec(`DROP TRIGGER block_insert`); err != nil {
		t.Fatal(err)
	}
	if _, err := app.publishSubmission(ctx, s, admin); err == nil || store.puts != 1 {
		t.Fatal("unexpected storage result", err)
	}
	var approvals, releases int
	if err := app.db.QueryRow(`SELECT (SELECT count(*) FROM publication_approvals WHERE revision=?), (SELECT count(*) FROM releases)`, reviewRevision(s)).Scan(&approvals, &releases); err != nil || approvals != 1 || releases != 0 {
		t.Fatal("incorrect interrupted publication state", err)
	}
}

func stageRequest(t *testing.T, id, version string, newOfficial bool) reviewRequest {
	src := gameZIP(t, id, version)
	return reviewRequest{Action: "stage", Apply: true, NewOfficial: newOfficial, reviewPin: reviewPin{id, version, sha256Hex(src)}, Archive: src}
}

func stageCommunityUpdate(t *testing.T, app *App) reviewRequest {
	t.Helper()
	ctx := context.Background()
	r := stageRequest(t, "surge-edging", "1.1.0", false)
	r.CommunityUpdate = true
	out, err := app.runReview(ctx, r)
	if err != nil {
		t.Fatal(err)
	}
	id := out.(map[string]string)["id"]
	if id != "sub_"+r.SHA256[:32] {
		t.Fatal("unexpected submission id", id)
	}
	if _, err := app.runReview(ctx, r); err == nil || !strings.Contains(err.Error(), "submission exists") {
		t.Fatal("duplicate community stage", err)
	}
	inspected, err := app.runReview(ctx, reviewRequest{Action: "inspect", ID: id})
	if err != nil {
		t.Fatal(err)
	}
	meta := inspected.(map[string]any)
	if meta["ownership"] != gameIDStatusAdmin || meta["authorName"] != "DK" || meta["sha256"] != r.SHA256 {
		t.Fatal("unexpected community inspection", meta)
	}
	return reviewRequest{Action: "publish", Apply: true, ID: id, Revision: meta["revision"].(string), reviewPin: r.reviewPin}
}

func TestStageCommunityUpdateKeepsOwnerAndPayout(t *testing.T) {
	app := reviewTestApp(t)
	ctx := context.Background()
	author := testIdentity(t, app, "author", "author@example.com", "author")
	admin := testIdentity(t, app, "admin", "admin@example.com", "admin")
	if _, err := publishTestGameAs(t, app, author, admin, "DK", "surge-edging", "1.0.0"); err != nil {
		t.Fatal(err)
	}
	r := stageCommunityUpdate(t, app)
	s, err := app.submissionByID(ctx, r.ID)
	if err != nil || s.UserID != reviewCommunityActor || !s.AuthorIsAdmin || s.StagedOwnerID != author.ID || s.Status != "pending" {
		t.Fatal(s, err)
	}
	if _, err := app.setGameOwner(ctx, r.GameID, reviewCommunityActor, "DK", admin.ID); err == nil {
		t.Fatal("service identity became a payout owner")
	}
	if _, err := app.runReview(ctx, r); err != nil {
		t.Fatal(err)
	}
	entry := registryEntryOf(t, app, r.GameID)
	if entry.Official || entry.Source != "community" || entry.AuthorName != "DK" || entry.Version != r.Version {
		t.Fatal("incorrect registry entry", entry)
	}
	owner, err := loadGameIDOwnership(ctx, app.db, r.GameID)
	if err != nil || owner.Assigned || owner.Official || owner.OwnerAuthorID != author.ID || owner.OwnerAuthorName != "DK" || owner.LatestVersion != r.Version {
		t.Fatal(owner, err)
	}
	record, err := app.createPayoutRecord(ctx, "2026-12", r.GameID, 100, nil, "", admin.ID)
	if err != nil || record.AuthorID != author.ID || record.AuthorName != "DK" {
		t.Fatal("payout owner changed", record, err)
	}
}

func TestCommunityUpdateDoesNotInheritOfficialOrigin(t *testing.T) {
	app := reviewTestApp(t)
	ctx := context.Background()
	author := testIdentity(t, app, "author", "author@example.com", "author")
	admin := testIdentity(t, app, "admin", "admin@example.com", "admin")
	insertOfficialRelease(t, app, "surge-edging", "1.0.0")
	assigned, err := app.setGameOwner(ctx, "surge-edging", author.ID, "DK", admin.ID)
	if err != nil {
		t.Fatal(err)
	}
	r := stageCommunityUpdate(t, app)
	if _, err := app.runReview(ctx, r); err != nil {
		t.Fatal(err)
	}
	if got, err := loadAssignedOwner(ctx, app.db, r.GameID); err != nil || got.AuthorID != assigned.AuthorID || got.AuthorName != assigned.AuthorName || got.SetAt != assigned.SetAt || got.SetBy != assigned.SetBy {
		t.Fatal("assignment changed", got, err)
	}
	if err := app.removeGameOwner(ctx, r.GameID); err != nil {
		t.Fatal(err)
	}
	if entry := registryEntryOf(t, app, r.GameID); entry.Official || entry.Source != "community" || entry.AuthorName != "DK" {
		t.Fatal("community release promoted on registry rebuild", entry)
	}
	if owner, err := app.gameOwner(ctx, app.db, r.GameID); err != nil || owner.AuthorID != "" {
		t.Fatal("service identity inherited payout", owner, err)
	}
}

func TestStageCommunityUpdateRejectsInvalidTargets(t *testing.T) {
	app := reviewTestApp(t)
	ctx := context.Background()
	author := testIdentity(t, app, "author", "author@example.com", "author")
	admin := testIdentity(t, app, "admin", "admin@example.com", "admin")
	app.config.OfficialPublisherIDs = []string{admin.ID}
	insertOfficialRelease(t, app, "official-game", "1.0.0")
	publishTestGame(t, app, admin, admin, "trusted-game", "1.0.0")
	publishTestGame(t, app, author, admin, "community-game", "1.0.0")
	if _, err := app.setGameOwner(ctx, "assigned-only", author.ID, "DK", admin.ID); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ id, version, want string }{
		{"official-game", "1.1.0", "existing community owner"},
		{"trusted-game", "1.1.0", "official game"},
		{"new-game", "1.0.0", "existing community owner"},
		{"assigned-only", "1.0.0", "existing community owner"},
		{"community-game", "0.9.0", "必须高于"},
		{"community-game", "1.0.0", "必须高于"},
	} {
		r := stageRequest(t, tc.id, tc.version, false)
		r.CommunityUpdate = true
		if _, err := app.runReview(ctx, r); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("unexpected stage result for %s %s: %v", tc.id, tc.version, err)
		}
	}
	r := stageRequest(t, "community-game", "1.1.0", false)
	if _, err := app.runReview(ctx, r); err == nil {
		t.Fatal("community update accepted without explicit mode")
	}
	r.NewOfficial, r.CommunityUpdate = true, true
	if _, err := app.runReview(ctx, r); err == nil || !strings.Contains(err.Error(), "mutually exclusive") {
		t.Fatal("conflicting stage modes", err)
	}
	if _, err := app.runReview(ctx, reviewRequest{Action: "pending", CommunityUpdate: true}); err == nil {
		t.Fatal("communityUpdate accepted outside stage")
	}
}

func TestCommunityUpdateRejectsLegacyBundledRelease(t *testing.T) {
	app := reviewTestApp(t)
	ctx := context.Background()
	author := testIdentity(t, app, "author", "author@example.com", "author")
	admin := testIdentity(t, app, "admin", "admin@example.com", "admin")
	publishTestGame(t, app, author, admin, "heart-rate-trainer", "1.0.0")
	if _, err := app.db.Exec(`UPDATE releases SET entry_json=json_set(entry_json, '$.packageSha256',
		'1cac2cfd13e77a0c7a563f0feccaf1556b666042f37587a398f079c018658d49') WHERE game_id='heart-rate-trainer'`); err != nil {
		t.Fatal(err)
	}
	if err := app.rebuildRegistry(ctx); err != nil {
		t.Fatal(err)
	}
	if !registryEntryOf(t, app, "heart-rate-trainer").Official {
		t.Fatal("expected a verified bundled release")
	}
	r := stageRequest(t, "heart-rate-trainer", "1.0.1", false)
	r.CommunityUpdate = true
	if _, err := app.runReview(ctx, r); err == nil || !strings.Contains(err.Error(), "official game") {
		t.Fatal("accepted a bundled release", err)
	}
}

func TestCommunityUpdateRechecksOwnerInBothTransactions(t *testing.T) {
	for _, when := range []string{"before approval", "after approval"} {
		t.Run(when, func(t *testing.T) {
			app := reviewTestApp(t)
			ctx := context.Background()
			author := testIdentity(t, app, "author", "author@example.com", "author")
			other := testIdentity(t, app, "other", "other@example.com", "author")
			admin := testIdentity(t, app, "admin", "admin@example.com", "admin")
			insertOfficialRelease(t, app, "surge-edging", "1.0.0")
			if _, err := app.setGameOwner(ctx, "surge-edging", author.ID, "DK", admin.ID); err != nil {
				t.Fatal(err)
			}
			r := stageCommunityUpdate(t, app)
			wantApprovals := 0
			if when == "before approval" {
				if _, err := app.setGameOwner(ctx, r.GameID, other.ID, "DK", admin.ID); err != nil {
					t.Fatal(err)
				}
				meta, err := app.runReview(ctx, reviewRequest{Action: "inspect", ID: r.ID})
				if err != nil || meta.(map[string]any)["ownership"] != gameIDStatusConflict {
					t.Fatal("inspect missed ownership conflict", meta, err)
				}
			} else {
				wantApprovals = 1
				if _, err := app.db.Exec(`CREATE TRIGGER change_owner AFTER INSERT ON publication_approvals
					BEGIN UPDATE game_owners SET author_id='other' WHERE game_id=NEW.game_id; END`); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := app.runReview(ctx, r); err == nil || !strings.Contains(err.Error(), "community ownership changed") {
				t.Fatal("accepted another owner with the same name", err)
			}
			var approvals, releases int
			if err := app.db.QueryRow(`SELECT (SELECT count(*) FROM publication_approvals), (SELECT count(*) FROM releases)`).Scan(&approvals, &releases); err != nil || approvals != wantApprovals || releases != 1 {
				t.Fatal("unexpected publication state", approvals, releases, err)
			}
		})
	}
}

func TestStageNewOfficialOnlyClaimsUnusedID(t *testing.T) {
	app := reviewTestApp(t)
	ctx := context.Background()
	author := testIdentity(t, app, "author", "user@example.com", "author")
	admin := testIdentity(t, app, "admin", "admin@example.com", "admin")
	insertOfficialRelease(t, app, "official-game", "1.0.0")
	if _, err := publishZip(t, app, author, admin, "community-game", "1.0.0"); err != nil {
		t.Fatal(err)
	}
	pendingZipSubmission(t, app, author, "claimed-game", "1.0.0")
	if _, err := app.db.Exec(`INSERT INTO game_owners(game_id,author_id,author_name) VALUES('assigned-game',?, 'Author')`, author.ID); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []struct {
		r    reviewRequest
		want string
	}{
		{stageRequest(t, "fresh-game", "1.0.0", false), "only existing"},
		{stageRequest(t, "official-game", "2.0.0", true), "already exists"},
		{stageRequest(t, "community-game", "2.0.0", true), "already exists"},
		{stageRequest(t, "claimed-game", "1.0.0", true), "open submission"},
		{stageRequest(t, "assigned-game", "1.0.0", true), "already exists"},
	} {
		if _, err := app.runReview(ctx, bad.r); err == nil || !strings.Contains(err.Error(), bad.want) {
			t.Fatalf("unsafe new official stage %s: %v", bad.r.GameID, err)
		}
	}
	if _, err := app.runReview(ctx, reviewRequest{Action: "inspect", ID: "sub_" + strings.Repeat("0", 32), NewOfficial: true}); err == nil {
		t.Fatal("newOfficial accepted outside stage")
	}
	var staged int
	if err := app.db.QueryRow(`SELECT COUNT(*) FROM submissions WHERE author_id=?`, reviewActor).Scan(&staged); err != nil || staged != 0 {
		t.Fatal("rejected stage left a submission", staged, err)
	}
	// Another author's draft that never uploaded a ZIP does not claim the ID.
	if _, err := app.createSubmission(ctx, author, "Author", "Draft", "", "zip", ""); err != nil {
		t.Fatal(err)
	}
	staged2, err := app.runReview(ctx, stageRequest(t, "fresh-game", "1.0.0", true))
	if err != nil {
		t.Fatal(err)
	}
	// Someone claims the ID after staging: publish must re-check and refuse.
	pendingZipSubmission(t, app, author, "fresh-game", "1.0.0")
	s, err := app.submissionByID(ctx, staged2.(map[string]string)["id"])
	if err != nil {
		t.Fatal(err)
	}
	pin := stageRequest(t, "fresh-game", "1.0.0", false).reviewPin
	if _, err := app.runReview(ctx, reviewRequest{ID: s.ID, Revision: reviewRevision(s), Action: "publish", Apply: true, reviewPin: pin}); err == nil || !strings.Contains(err.Error(), "open submission") {
		t.Fatalf("publish ignored a claim made after staging: %v", err)
	}
}

func TestStageNewOfficialPublishesOfficialAndAllowsUpdates(t *testing.T) {
	app := reviewTestApp(t)
	ctx := context.Background()
	author := testIdentity(t, app, "author", "user@example.com", "author")
	admin := testIdentity(t, app, "admin", "admin@example.com", "admin")
	publish := func(r reviewRequest) {
		t.Helper()
		out, err := app.runReview(ctx, r)
		if err != nil {
			t.Fatal(err)
		}
		s, err := app.submissionByID(ctx, out.(map[string]string)["id"])
		if err != nil || !s.AuthorIsAdmin || s.UserID != reviewActor {
			t.Fatal(s, err)
		}
		inspected, err := app.runReview(ctx, reviewRequest{Action: "inspect", ID: s.ID})
		if err != nil {
			t.Fatal(err)
		}
		if got := inspected.(map[string]any)["ownership"]; got != gameIDStatusNew && got != gameIDStatusAdmin {
			t.Fatalf("ownership %v", got)
		}
		if _, err := app.runReview(ctx, reviewRequest{ID: s.ID, Revision: reviewRevision(s), Action: "publish", Apply: true, reviewPin: r.reviewPin}); err != nil {
			t.Fatal(err)
		}
	}
	publish(stageRequest(t, "fresh-game", "1.0.0", true))
	entry := registryEntryOf(t, app, "fresh-game")
	if !entry.Official || entry.Source != "builtin" || entry.Version != "1.0.0" {
		t.Fatalf("first release not official: %#v", entry)
	}
	owner, err := app.gameOwner(ctx, app.db, "fresh-game")
	if err != nil || owner.AuthorID != "" {
		t.Fatal("staged official release gained a payout owner", owner, err)
	}
	if _, err := app.runReview(ctx, stageRequest(t, "fresh-game", "1.0.1", true)); err == nil {
		t.Fatal("newOfficial accepted an existing ID")
	}
	publish(stageRequest(t, "fresh-game", "1.0.1", false))
	if entry := registryEntryOf(t, app, "fresh-game"); !entry.Official || entry.Version != "1.0.1" {
		t.Fatalf("update lost official: %#v", entry)
	}
	if _, err := publishZip(t, app, author, admin, "fresh-game", "2.0.0"); err == nil {
		t.Fatal("community author published over new official ID")
	}
	ownership, err := loadGameIDOwnership(ctx, app.db, "fresh-game")
	if err != nil || !ownership.Official || ownership.OwnerAuthorID != "" || ownership.LatestVersion != "1.0.1" {
		t.Fatal(ownership, err)
	}
}
