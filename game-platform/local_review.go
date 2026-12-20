package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// No TCP listener, public route, browser session, or account-center credential.
const reviewSocket = "/run/game-platform/review.sock"
const reviewActor = "service:game-review"
const reviewCommunityActor = "service:game-review-community"

func isReviewActor(id string) bool {
	return id == reviewActor || id == reviewCommunityActor
}

var submissionIDPattern = regexp.MustCompile(`^sub_[0-9a-f]{32}$`)
var reviewDigestPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

type reviewPin struct {
	GameID  string `json:"gameId"`
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
}

func (p reviewPin) matches(game *preparedGame, source []byte) bool {
	return game.ID == p.GameID && game.Version == p.Version && sha256Hex(source) == p.SHA256
}

type reviewRequest struct {
	reviewPin
	Action   string `json:"action"`
	ID       string `json:"id"`
	Revision string `json:"revision"`
	Note     string `json:"note"`
	Archive  []byte `json:"archive"`
	Apply    bool   `json:"apply"`
	// NewOfficial lets stage claim an entirely unused ID as a new official game.
	NewOfficial     bool `json:"newOfficial"`
	CommunityUpdate bool `json:"communityUpdate"`
}

// Include the actor, metadata and monotonic resubmission timestamp, but return only the digest.
func reviewRevision(s Submission) string {
	body, _ := json.Marshal(struct {
		Submission
		OwnerID string `json:"stagedOwnerId,omitempty"`
	}{s, s.StagedOwnerID})
	return sha256Hex(body)
}

func (a *App) startLocalReview() (func(), error) {
	dir, err := os.Lstat(filepath.Dir(reviewSocket))
	if err != nil || !dir.IsDir() || dir.Mode().Perm() != 0700 {
		return nil, errors.New("local review requires private systemd runtime directory (0700)")
	}
	// RuntimeDirectory is recreated by systemd. Never unlink an unknown file.
	ln, err := net.Listen("unix", reviewSocket)
	if err != nil {
		return nil, err
	}
	if err = os.Chmod(reviewSocket, 0600); err != nil {
		ln.Close()
		return nil, err
	}
	srv := &http.Server{Handler: http.HandlerFunc(a.localReview), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 35 * time.Second, WriteTimeout: 150 * time.Second, IdleTimeout: 10 * time.Second}
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("local review stopped: %v", err)
		}
	}()
	return func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := srv.Shutdown(ctx); err != nil {
			log.Printf("local review shutdown: %v", err)
		}
	}, nil
}

// The private listener has a single fixed RPC; it never forwards to the admin mux.
func (a *App) localReview(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" || r.URL.Path != "/review" || r.Header.Get("Origin") != "" ||
		r.Header.Get("Content-Type") != "application/json" {
		http.NotFound(w, r)
		return
	}
	var req reviewRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4*((a.config.MaxUploadBytes+2)/3)+8192))
	dec.DisallowUnknownFields()
	if dec.Decode(&req) != nil || dec.Decode(&struct{}{}) != io.EOF {
		writeError(w, 400, "BAD_REQUEST", "invalid review request")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 140*time.Second)
	defer cancel()
	result, err := a.runReview(ctx, req)
	if err != nil {
		log.Printf("review actor=%s action=%.32q id=%.40q game=%.63q version=%.40q sha=%.64q failed: %.250q",
			reviewActor, req.Action, req.ID, req.GameID, req.Version, req.SHA256, err.Error())
		writeError(w, 409, "REVIEW_FAILED", err.Error())
		return
	}
	log.Printf("review actor=%s action=%q id=%q game=%.63q version=%.40q sha=%.64q ok",
		reviewActor, req.Action, req.ID, req.GameID, req.Version, req.SHA256)
	writeJSON(w, 200, result)
}

// Non-login service identity, solely for reviewer/author foreign keys and audit.
func (a *App) ensureReviewActor(ctx context.Context, actor string) error {
	_, err := a.db.ExecContext(ctx, `INSERT INTO identities(id,email,created_at,updated_at) VALUES(?,NULL,?,?) ON CONFLICT(id) DO NOTHING`, actor, nowUnix(), nowUnix())
	if err != nil {
		return err
	}
	var id string
	return a.db.QueryRowContext(ctx, `SELECT id FROM identities WHERE id=? AND email IS NULL AND phone_masked=''`, actor).Scan(&id)
}

func reviewSummary(s Submission) map[string]any {
	return map[string]any{"id": s.ID, "status": s.Status, "kind": s.Kind, "title": s.Title,
		"authorName": s.AuthorName, "updatedAt": s.UpdatedAt, "releaseId": s.ReleaseID}
}

func (a *App) runReview(ctx context.Context, req reviewRequest) (any, error) {
	if req.Action != "stage" && (req.NewOfficial || req.CommunityUpdate) {
		return nil, errors.New("newOfficial and communityUpdate only apply to stage")
	}
	switch req.Action {
	case "pending":
		rows, err := a.listSubmissions(ctx, "", "pending", true)
		if err != nil {
			return nil, err
		}
		out := make([]map[string]any, 0, len(rows))
		for _, s := range rows {
			out = append(out, reviewSummary(s))
		}
		return out, nil
	case "releases":
		return a.listActiveReleases(ctx)
	case "inspect", "source", "stage", "publish", "changes_requested", "rejected":
	default:
		return nil, errors.New("unsupported review action")
	}
	write := req.Action != "inspect" && req.Action != "source"
	if write && (!req.Apply || !gameIDPattern.MatchString(req.GameID) ||
		!semverPattern.MatchString(req.Version) || !reviewDigestPattern.MatchString(req.SHA256)) {
		return nil, errors.New("write requires apply, gameId, version and complete source SHA-256")
	}
	if req.Action == "stage" {
		if req.ID != "" || req.Revision != "" {
			return nil, errors.New("stage does not take a submission id or revision")
		}
		return a.stageOfficial(ctx, req)
	}
	if !submissionIDPattern.MatchString(req.ID) || len(req.Archive) > 0 {
		return nil, errors.New("invalid submission request")
	}
	s, err := a.submissionByID(ctx, req.ID)
	if err != nil {
		return nil, err
	}
	if req.Action == "inspect" && (s.Status != "pending" || s.Kind != "zip") {
		out := reviewSummary(s)
		out["reviewNote"] = s.ReviewNote
		return out, nil
	}
	prefix := a.config.SubmissionPrefix + "/" + s.ID + "/"
	validKey := s.ZipKey == prefix+"source.zip"
	if isReviewActor(s.UserID) {
		digest := strings.TrimSuffix(strings.TrimPrefix(s.ZipKey, prefix), ".zip")
		validKey = reviewDigestPattern.MatchString(digest) && s.ZipKey == prefix+digest+".zip"
	}
	if s.Status != "pending" || s.Kind != "zip" || !validKey {
		return nil, errors.New("only pending ZIP submissions are supported")
	}
	if write && req.Revision != reviewRevision(s) {
		return nil, errors.New("review revision mismatch; inspect again")
	}
	if req.Action == "publish" {
		if err := a.ensureReviewActor(ctx, reviewActor); err != nil {
			return nil, err
		}
		entry, err := a.publishChecked(ctx, s, reviewActor, &req.reviewPin)
		if err != nil {
			return nil, err
		}
		return map[string]any{"id": s.ID, "gameId": entry.ID, "version": entry.Version,
			"packageSha256": entry.PackageSHA256, "path": entry.Path, "packageUrl": entry.PackageURL}, nil
	}
	source, err := a.submissionArchive(ctx, s)
	if err != nil {
		return nil, err
	}
	if req.Action == "source" {
		if req.SHA256 != sha256Hex(source) {
			return nil, errors.New("source SHA-256 mismatch")
		}
		return map[string]any{"archive": source}, nil
	}
	game, err := prepareGameArchive(source, a.config)
	if err != nil {
		return nil, err
	}
	if req.Action == "inspect" {
		out := reviewSummary(s)
		out["revision"] = reviewRevision(s)
		out["description"], out["gameId"], out["version"] = s.Description, game.ID, game.Version
		out["sha256"], out["packageSha256"] = sha256Hex(source), game.PackageHash
		out["files"], out["manifest"] = game.RegistryFiles, game.Manifest
		if s.UserID == reviewCommunityActor {
			out["ownership"] = gameIDStatusAdmin
			if _, err := a.checkPublicationOwnership(ctx, a.db, s, game.ID, game.Version); err != nil {
				out["ownership"] = gameIDStatusConflict
			}
		} else {
			out["ownership"] = a.gameIDStatus(ctx, a.db, s.UserID, s.AuthorIsAdmin, game.ID, game.Version)
		}
		return out, nil
	}
	if !req.matches(game, source) {
		return nil, errors.New("review pin mismatch")
	}
	if err := a.ensureReviewActor(ctx, reviewActor); err != nil {
		return nil, err
	}
	updated, err := a.reviewPending(ctx, s, reviewActor, req.Action, req.Note)
	if err != nil {
		return nil, err
	}
	return reviewSummary(updated), nil
}

// Existing official IDs are the default. Other modes must be explicitly selected.
func (a *App) stageOfficial(ctx context.Context, req reviewRequest) (any, error) {
	if req.NewOfficial && req.CommunityUpdate {
		return nil, errors.New("newOfficial and communityUpdate are mutually exclusive")
	}
	game, err := prepareGameArchive(req.Archive, a.config)
	if err != nil {
		return nil, err
	}
	if !req.matches(game, req.Archive) {
		return nil, errors.New("stage source pin mismatch")
	}
	a.publishMu.Lock()
	defer a.publishMu.Unlock()
	owner, err := loadGameIDOwnership(ctx, a.db, game.ID)
	if err != nil {
		return nil, err
	}
	actor, authorName, stagedOwnerID := reviewActor, "UnderSilicon", ""
	if req.CommunityUpdate {
		if err := a.requireCommunityOwner(ctx, a.db, game.ID, owner); err != nil {
			return nil, err
		}
		actor, authorName, stagedOwnerID = reviewCommunityActor, owner.OwnerAuthorName, owner.OwnerAuthorID
	} else if req.NewOfficial {
		if owner.exists() {
			return nil, errors.New("game ID already exists; stage without newOfficial")
		}
		if err := a.requireUnclaimedGameID(ctx, a.db, game.ID, ""); err != nil {
			return nil, err
		}
	} else if !owner.Official {
		return nil, errors.New("only existing, unassigned official IDs can be staged")
	}
	if err := requireHigherVersion(game.Version, owner); err != nil {
		return nil, err
	}
	if err := a.ensureReviewActor(ctx, actor); err != nil {
		return nil, err
	}
	// Deterministic ID prevents creating another pending submission after a lost response.
	id := "sub_" + req.SHA256[:32]
	key := a.config.SubmissionPrefix + "/" + id + "/" + req.SHA256 + ".zip"
	var count int
	if err := a.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM submissions WHERE id=?`, id).Scan(&count); err != nil {
		return nil, err
	}
	if count != 0 {
		return nil, fmt.Errorf("submission exists: inspect %s", id)
	}
	if err := a.store.Put(ctx, key, req.Archive, "application/zip"); err != nil {
		return nil, err
	}
	check, err := a.store.Get(ctx, key, a.config.MaxUploadBytes)
	if err != nil || sha256Hex(check) != req.SHA256 {
		return nil, errors.New("private archive readback failed")
	}
	now := nowUnix()
	_, err = a.db.ExecContext(ctx, `INSERT INTO submissions(id,author_id,author_name,title,description,kind,zip_key,status,author_is_admin,staged_owner_id,created_at,updated_at)
		VALUES(?,?,?,?,?,'zip',?,'pending',1,?,?,?)`, id, actor, authorName, game.Title, game.Description, key, stagedOwnerID, now, now)
	if err != nil {
		return nil, err
	}
	log.Printf("review staged id=%s game=%s version=%s sha=%s new=%t author=%s", id, game.ID, game.Version, req.SHA256, req.NewOfficial, actor)
	return map[string]string{"id": id, "status": "pending", "sha256": req.SHA256}, nil
}

// A new official ID must not be in use by anyone else: no approval or partial
// publication, and no other author's open ZIP submission declaring this ID.
// Open submissions do not own an ID (the first release does), so this is a
// courtesy check: unreadable archives are skipped instead of blocking every
// first release. Git submissions are not cloned; publication enforces ownership.
func (a *App) requireUnclaimedGameID(ctx context.Context, q queryer, gameID, self string) error {
	var approvals int
	if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM publication_approvals WHERE game_id=? AND submission_id<>?`, gameID, self).Scan(&approvals); err != nil {
		return err
	}
	if approvals != 0 {
		return errors.New("game ID has a recorded approval; check releases first")
	}
	rows, err := q.QueryContext(ctx, `SELECT id, status, zip_key FROM submissions
		WHERE kind='zip' AND status IN ('draft','pending','changes_requested') AND author_id<>?`, reviewActor)
	if err != nil {
		return err
	}
	type openZip struct{ id, status, key string }
	var open []openZip
	for rows.Next() {
		var item openZip
		if err := rows.Scan(&item.id, &item.status, &item.key); err != nil {
			rows.Close()
			return err
		}
		open = append(open, item)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, item := range open {
		source, err := a.store.Get(ctx, item.key, a.config.MaxUploadBytes)
		if err != nil {
			log.Printf("review new-official skipped unreadable submission id=%s status=%s", item.id, item.status)
			continue
		}
		if game, err := prepareGameArchive(source, a.config); err == nil && game.ID == gameID {
			return fmt.Errorf("game ID is claimed by open submission %s", item.id)
		}
	}
	return nil
}
