# Two-day REVIEW loop (PowerShell 5.1). Companion to two_day_driver.ps1.
#
# Every 3 hours, when no agy job is running, it starts ONE headless OpenCode
# session on a FREE model to review the last commits of all three repos, asks
# the aistudio and gemini MCPs for a second opinion on the riskiest diff, and
# appends findings to references/two_day_reviews.md. It never edits product
# code and never commits: the agy driver owns changes, this loop owns scrutiny.
#
#   powershell -ExecutionPolicy Bypass -File scripts\autonomy\two_day_review_driver.ps1

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$LogDir = Join-Path $RepoRoot ".session-evidence\two_day"
$Deadline = (Get-Date).AddHours(48)

$Models = @(
  "opencode/glm-5.3-flash-free",
  "opencode/deepseek-v4.1-flash-free",
  "opencode/hy4-flash-free",
  "opencode/flint-40b-free"
)

if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
$cycle = 0

while ((Get-Date) -lt $Deadline) {
  while (Get-Process agy -ErrorAction SilentlyContinue) {
    Start-Sleep -Seconds 300
  }

  $cycle = $cycle + 1
  $model = $Models[($cycle - 1) % $Models.Count]
  $log = Join-Path $LogDir ("review-{0:d2}.log" -f $cycle)
  "=== review cycle $cycle at $(Get-Date -Format s), model $model ===" | Out-File -Append -LiteralPath $log

  $prompt = @"
Read-only review cycle inside C:\Users\DELL\Desktop\Burgonomics (three repos: root, burgonomics-partner, burgonomics-foundation-core).
Do NOT edit product code, do NOT run git add/commit/push, do NOT run production commands. Your ONE permitted write is appending a section to references\two_day_reviews.md.
1. Read references\two_day_state.json, references\two_day_reviews.md and references\promise_ledger_2026-12-26.md.
2. For each repo run: git -C <repo> log -3 --oneline, git -C <repo> show --stat -3, and read the full diff of the last commit that mentions two-day or gaps.
3. Judge only real defects: money math, authz, idempotency, races, fail-closed behaviour, misleading copy, a test that cannot catch the bug it claims. Ignore style.
4. Ask the aistudio MCP (free Gemini) for a second opinion on the single riskiest diff, and the gemini MCP for a one-paragraph sanity check of your conclusions. Cite what they said.
5. Append a compact section to references\two_day_reviews.md titled Review cycle $cycle with: verdict, up to 5 findings (severity, file:line, why, smallest fix), and explicit no-new-defects if that is the truth.
End with one line: REVIEW-DONE.
Never write absolute Windows paths (C:\Users\...): use repo-relative paths only, because the root guard fails a tracked markdown file that leaks a developer-machine path.
"@

  & opencode run --model $model --agent general --format default $prompt *>> $log
  "review exit=$LASTEXITCODE" | Out-File -Append -LiteralPath $log

  Start-Sleep -Seconds 10800
}

"REVIEW DRIVER END at $(Get-Date -Format s)" | Out-File -Append -LiteralPath (Join-Path $LogDir "reviews.log")
