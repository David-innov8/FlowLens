package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTransfer(t *testing.T) {
	svc := &TransferService{Repo: NewMemoryRepo()}
	if err := svc.Transfer("alice", "bob", 30); err != nil {
		t.Fatal(err)
	}
	if got := svc.Repo.Balance("bob"); got != 80 {
		t.Fatalf("bob balance = %d, want 80", got)
	}
}

func TestTransferHandler(t *testing.T) {
	api := &API{Transfers: &TransferService{Repo: NewMemoryRepo()}}
	rec := httptest.NewRecorder()
	api.Transfer(rec, httptest.NewRequest(http.MethodPost, "/transfer?from=alice&to=bob&amount=10", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body)
	}
}
