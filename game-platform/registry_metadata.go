package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
)

func (a *App) isOfficialPublisher(authorID string, authorIsAdmin bool) bool {
	return authorIsAdmin && authorID != "" && !isReviewActor(authorID) && slices.Contains(a.config.OfficialPublisherIDs, authorID)
}

// Only the authorized local review socket creates these submissions (stageOfficial).
// Their releases count as first-party, like imports; reviewActor is never an owner.
func stagedOfficial(authorID string, authorIsAdmin bool) bool {
	return authorIsAdmin && authorID == reviewActor
}

// Classify from the origin of this ID, not from the newest release, the
// reviewer, or ownership of a later submission. Do not alter payout ownership.
func (a *App) registryOfficial(ctx context.Context, q queryer, gameID string, ownership gameIDOwnership) (bool, error) {
	if ownership.Assigned {
		return false, nil
	}
	var raw, submissionID, authorID string
	var authorIsAdmin bool
	err := q.QueryRowContext(ctx, `SELECT r.entry_json, COALESCE(r.submission_id, ''),
		COALESCE(s.author_id, ''), COALESCE(s.author_is_admin, 0)
		FROM releases r LEFT JOIN submissions s ON s.id = r.submission_id
		WHERE r.game_id = ? ORDER BY r.created_at ASC, r.rowid ASC LIMIT 1`, gameID).
		Scan(&raw, &submissionID, &authorID, &authorIsAdmin)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if submissionID != "" && authorID == reviewActor {
		return stagedOfficial(authorID, authorIsAdmin) && ownership.Official, nil
	}
	if submissionID != "" {
		return ownership.OwnerAuthorID == authorID && a.isOfficialPublisher(authorID, authorIsAdmin), nil
	}
	if !ownership.Official {
		return false, nil
	}
	// The old registry also included imports from community authors (source=online).
	var origin struct {
		Source string `json:"source"`
	}
	if err := json.Unmarshal([]byte(raw), &origin); err != nil {
		return false, err
	}
	return origin.Source == "builtin", nil
}

// Keep test classification aligned with frontend/src/play/library.ts (remote-only).
var testGameTitle = regexp.MustCompile(`联调|[（(]测试[)）]|测试版|(^|[^A-Za-z])[Qq][Aa]([^A-Za-z]|$)`)

func testMark(test, category, tags any) bool {
	if test == true || category == "test" {
		return true
	}
	for _, tag := range anySlice(tags) {
		if tag == "test" {
			return true
		}
	}
	return false
}

func (entry *RegistryEntry) setRegistryMetadata(official, rowTest bool, title string) {
	entry.Official = official
	id := strings.ToLower(entry.ID)
	entry.Test = rowTest || testMark(entry.Manifest["test"], entry.Manifest["category"], entry.Manifest["tags"]) ||
		entry.ID == "device-control" || strings.HasPrefix(id, "qa-") || strings.HasPrefix(id, "zz-") || testGameTitle.MatchString(title)
	// The public entry is authoritative; never echo a submission's official claim
	// in its registry manifest. The immutable game files and their hashes stay intact.
	delete(entry.Manifest, "official")
	entry.ReleaseNotes = manifestText(entry.Manifest, "releaseNotes")
	entry.MinClientVersion = manifestText(entry.Manifest, "minClientVersion")
}

const legacyBundledGameID = "heart-rate-trainer"

// This legacy submission predates first-party publishing. All four files
// match the shipped sources. Never grant trust to its uploader or a new hash.
func verifiedBundledRelease(entry RegistryEntry, owner gameIDOwnership) bool {
	return !owner.Assigned && entry.ID == legacyBundledGameID && entry.Version == "1.0.0" &&
		entry.PackageSHA256 == "1cac2cfd13e77a0c7a563f0feccaf1556b666042f37587a398f079c018658d49"
}

// Legacy entries can carry test/category/tags directly on the row as well as
// inside the manifest. Accept only the exact marker types used by the PC.
func decodeRegistryEntry(raw string) (entry RegistryEntry, rowTest bool, title string, err error) {
	row := struct {
		*RegistryEntry
		Official         json.RawMessage `json:"official"` // Ignore the stored flag; always rederive it.
		ReleaseNotes     json.RawMessage `json:"releaseNotes"`
		MinClientVersion json.RawMessage `json:"minClientVersion"`
		Test             any             `json:"test"`
		Category         any             `json:"category"`
		Tags             any             `json:"tags"`
		Name             string          `json:"name"`
	}{RegistryEntry: &entry}
	if err = json.Unmarshal([]byte(raw), &row); err != nil {
		return
	}
	title = entry.Title
	if title == "" {
		title = row.Name
	}
	if title == "" {
		title = entry.ID
	}
	return entry, testMark(row.Test, row.Category, row.Tags), title, nil
}

func manifestText(manifest map[string]any, key string) string {
	value, _ := manifest[key].(string)
	if strings.TrimSpace(value) == "" {
		return ""
	}
	return value
}
