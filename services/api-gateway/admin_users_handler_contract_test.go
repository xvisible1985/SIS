package main

import (
	"os"
	"strings"
	"testing"
)

func TestListAdminUsersSelectsStoredUsernameForDisplay(t *testing.T) {
	source, err := os.ReadFile("admin_users_handler.go")
	if err != nil {
		t.Fatalf("read handler source: %v", err)
	}
	handler := string(source)
	start := strings.Index(handler, "func (s *Server) ListAdminUsers")
	if start < 0 {
		t.Fatal("ListAdminUsers handler not found")
	}
	if !strings.Contains(handler[start:], "NULLIF(username, ''), email") {
		t.Fatal("ListAdminUsers must select users.username so imported account names can appear in the admin list")
	}
	if !strings.Contains(handler[start:], "&u.Name") {
		t.Fatal("ListAdminUsers must scan the stored username into the response name")
	}
}
