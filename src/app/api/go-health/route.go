package route

import (
	"encoding/json"
	"net/http"
)

// GET answers from the Go runtime rather than Node.js. It is the pilot for
// Next.js experimental Go route handlers and returns no app data.
func GET(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(map[string]any{"ok": true, "runtime": "go"})
}
