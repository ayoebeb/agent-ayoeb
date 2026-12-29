package qwenacp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// qwenCmd is the launcher npm writes for @qwen-code/qwen-code 0.31.1.
const qwenCmd = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@qwen-code\\qwen-code\\cli-entry.js\" %*\r\n"

const fakeQwenRecordEnv = "AO_TEST_FAKE_QWEN_RECORD"

type fakeQwenRecord struct {
	Args  []string `json:"args"`
	Model string   `json:"model"`
}

// runFakeQwen answers like Qwen Code 0.31.1, which adds the auth type to every
// model id it offers. The test binary plays node.exe; see TestMain.
func runFakeQwen() {
	record := fakeQwenRecord{Args: os.Args[2:]}
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		var request struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				ModelID string `json:"modelId"`
			} `json:"params"`
		}
		if json.Unmarshal(scanner.Bytes(), &request) != nil || len(request.ID) == 0 {
			continue
		}
		result := `{}`
		switch request.Method {
		case "initialize":
			result = `{"protocolVersion":1,"agentCapabilities":{"loadSession":true},"authMethods":[]}`
		case "session/new":
			result = `{"sessionId":"fake","models":{"currentModelId":"other(openai)","availableModels":[` +
				`{"modelId":"other(openai)","name":"Other"},{"modelId":"qwen4-35b(openai)","name":"Qwen4"}]}}`
		case "session/set_model":
			record.Model = request.Params.ModelID
			content, _ := json.Marshal(record)
			_ = os.WriteFile(os.Getenv(fakeQwenRecordEnv), content, 0o600)
		}
		_, _ = fmt.Fprintf(os.Stdout, `{"jsonrpc":"2.0","id":%s,"result":%s}`+"\n", request.ID, result)
	}
}

func TestStartThroughNpmLauncherWithLongPromptAndBareModelID(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("npm writes a .cmd launcher only on Windows")
	}
	prefix := t.TempDir()
	entry := filepath.Join(prefix, "node_modules", "@qwen-code", "qwen-code", "cli-entry.js")
	if err := os.MkdirAll(filepath.Dir(entry), 0o755); err != nil {
		t.Fatal(err)
	}
	shim := filepath.Join(prefix, "qwen.cmd")
	for path, content := range map[string]string{entry: "", shim: qwenCmd} {
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	self, err := os.ReadFile(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(prefix, "node.exe"), self, 0o700); err != nil {
		t.Fatal(err)
	}

	recordPath := filepath.Join(t.TempDir(), "record.json")
	env := envMap()
	env[fakeQwenRecordEnv] = recordPath
	prompt := strings.TrimSpace(strings.Repeat("Follow \"AO\" & use 100% of <C:\\work>.\n", 640))
	if len(prompt) < 3*8191-1000 {
		t.Fatalf("prompt is only %d characters", len(prompt))
	}

	driver := newDriver(&fakePlugin{status: ports.AgentAuthStatusAuthorized, binary: shim},
		func(context.Context, string) error { return nil }, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	conversation, err := driver.Start(ctx, ports.ChatStartConfig{
		SessionID: "npm-launcher", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
		Env: env, Model: "qwen4-35b", SystemPrompt: prompt,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	if err := conversation.(interface{ Terminate() error }).Terminate(); err != nil {
		t.Fatalf("Terminate: %v", err)
	}

	content, err := os.ReadFile(recordPath)
	if err != nil {
		t.Fatal(err)
	}
	var record fakeQwenRecord
	if err := json.Unmarshal(content, &record); err != nil {
		t.Fatal(err)
	}
	if record.Model != "qwen4-35b(openai)" {
		t.Fatalf("selected model = %q, want the id Qwen advertised", record.Model)
	}
	if got := record.Args[len(record.Args)-1]; got != prompt {
		t.Fatalf("system prompt arrived changed: %d characters, want %d", len(got), len(prompt))
	}
}
