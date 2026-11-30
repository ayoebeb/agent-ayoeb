package cli

import "testing"

func TestStartsDevServer(t *testing.T) {
	blocked := []string{
		"npm run dev",
		"npm start",
		"npm run start -- --port 3000",
		"npm --prefix frontend run dev:web",
		"cd frontend && npm run dev",
		"pnpm dev",
		"pnpm --filter web run dev",
		"pnpm -w run start",
		"yarn start",
		"yarn workspace web dev",
		"bun run dev",
		"bun dev",
		"npm run preview",
		"rtk npm run dev",
		"PORT=4000 NODE_ENV=development npm run dev",
		"next dev -p 3001",
		"npx next dev",
		"vite",
		"npx vite --port 5173",
		"./node_modules/.bin/vite --host",
		"pnpm exec vite",
		"yarn vite",
		"ng serve",
		"nodemon index.js",
		"rails s",
		"bundle exec rails server",
		"flask --app app run",
		"python -m flask run",
		"php -S localhost:8000",
		"php artisan serve",
		"dotnet watch run",
		"python -m http.server 8000",
		"python manage.py runserver",
		"uvicorn main:app --reload",
		"astro dev",
		"npx http-server .",
		"npx serve dist",
		"npm run dev &",
		"nohup npm run dev > dev.log 2>&1 &",
		"(npm run dev &) ; sleep 3",
		"npm run dev 2>&1 | tee dev.log",
		"echo start; vite",
		"bash -lc 'npm run dev'",
		"cmd /c npm run dev",
		"node server.js &",
		"node serve.mjs &",
		"command npm start",
		"git status\nnpm run dev",
		"cat > a <<'EOF'\ntext\nEOF\nnpm run dev",
	}
	for _, command := range blocked {
		if !startsDevServer(command, false, false) {
			t.Errorf("should be refused: %q", command)
		}
	}
	allowed := []string{
		"ao preview start web",
		"ao staging start",
		"ao preview http://localhost:5173",
		"npm test",
		"npm run test:e2e",
		"npm run build",
		"npm run dev:build",
		"npm run lint",
		"npm install",
		"npm ci && npm run typecheck",
		"npx playwright test",
		"npx vitest run",
		"pnpm vitest",
		"vite build",
		"npx vite build --mode production",
		"vite --version",
		"next build",
		"ng build",
		"go test ./...",
		"go run ./cmd/ao status",
		"AO_PORT=3071 AO_DATA_DIR=/tmp/lab ao daemon &",
		"node server.js",
		"node scripts/generate.js &",
		"dotnet watch test",
		"dotnet build",
		"echo \"npm run dev\"",
		"grep -rn 'next dev' README.md",
		"git commit -m \"fix: vite dev server\"",
		"git commit -F - <<'EOF'\nnpm run dev\nEOF",
		"# npm run dev\nls",
		"timeout 20 npm run dev",
		"flask routes",
		"rails test",
		"npm run dev --help",
		"cat package.json | grep dev",
		"git stash apply stash@{0}",
		"make build",
		"command -v vite",
		"which nodemon",
	}
	for _, command := range allowed {
		if startsDevServer(command, false, false) {
			t.Errorf("should be allowed: %q", command)
		}
	}
}

func TestStartsDevServerPowerShellAndBackgroundCalls(t *testing.T) {
	blocked := []string{
		"npm run dev",
		`Start-Process npm -ArgumentList "run","dev"`,
		`Start-Process -FilePath "npm.cmd" -ArgumentList "run dev" -NoNewWindow`,
		`Start-Process -FilePath npm -ArgumentList @('run','dev') -WorkingDirectory C:\x`,
		`Start-Process node -ArgumentList server.js`,
		`start npm start`,
		`& "npm" run dev`,
		`.\node_modules\.bin\vite.cmd`,
		`$env:PORT='1'; npm run dev`,
		`Start-Job { npm run dev }`,
	}
	for _, command := range blocked {
		if !startsDevServer(command, true, false) {
			t.Errorf("should be refused: %q", command)
		}
	}
	allowed := []string{
		`Start-Process notepad`,
		`Start-Process npm -ArgumentList "run","build" -Wait`,
		"git commit -m @'\nnpm run dev\n'@",
		`Write-Output "vite"`,
		`ao staging status`,
	}
	for _, command := range allowed {
		if startsDevServer(command, true, false) {
			t.Errorf("should be allowed: %q", command)
		}
	}
	// run_in_background does not make an ordinary command a server.
	if startsDevServer("npm run build", false, true) || !startsDevServer("node dev-server.mjs", false, true) {
		t.Error("run_in_background handling is wrong")
	}
}
