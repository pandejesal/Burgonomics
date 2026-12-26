# Two-day autonomous driver (PowerShell 5.1) — one work item per cycle.
#
# Each cycle: run agy (Gemini Helium) on ONE queue item, then the gates for the
# repos it touched, then commit+push only if every gate is green. A red gate stops
# the driver (review, don't compound). No production deploy, no vendor calls.
#
#   powershell -ExecutionPolicy Bypass -File scripts\autonomy\two_day_driver.ps1

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$StateFile = Join-Path $RepoRoot "references\two_day_state.json"
$LogDir = Join-Path $RepoRoot ".session-evidence\two_day"
$AgY = "C:\Users\DELL\AppData\Local\agy\bin\agy.exe"
$Deadline = (Get-Date).AddHours(48)
$Partner = Join-Path $RepoRoot "burgonomics-partner"
$Customer = Join-Path $RepoRoot "burgonomics-foundation-core"

$Queue = @(
  "A1", "A2", "B1", "B2", "B3", "B4", "B5",
  "C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8",
  "D3", "D1", "D2", "D4", "D5", "E1"
)
$ItemPrompts = @{
  "A1" = "Wave A1: the promise-ledger + gap-fix run just finished. Review every change it made in this worktree (git status/diff in all three repos) against its report references/promise_gap_fixes_2026-12-26.md and the ledger. Fix any overstatement, broken test or unsafe change. This item finishes with a clean tree ready to commit."
  "A2" = "Wave A2: verify every claim in references/promise_gap_fixes_2026-12-26.md against the code; correct any overstatement in references/promise_ledger_2026-12-26.md and the gap-fixes file. Documentation/test corrections only."
  "B1" = "Wave B1 (P-66): implement the customer-facing franchise-lead intake end to end (form -> franchise_leads/{id} with franchiseLeadSchema, rules, rules test, request id). No fake success."
  "B2" = "Wave B2 (P-67): add POST /api/error-report so the customer redacted error beacon stops 404ing: rate-limited, PII-free, bounded body, tested."
  "B3" = "Wave B3 (P-69): implement the customer phone-change flow properly (server-verified OTP change, idempotent, audited), or, if it needs a vendor/number it does not have, implement the fail-closed half and mark the rest owner-only."
  "B4" = "Wave B4 (P-70): implement partner staff PIN sign-in exchange (hashed PIN, lockout, custom token), or keep it fail-closed and correct the promise. Security first."
  "B5" = "Wave B5 (P-74): server-side age gate where dateOfBirth exists (deny under-18 orders/payments fail-closed), tested."
  "C1" = "Wave C1 (P-17): stop the partner menu client from auto-running the POS sync on mount; the vendor push model is the contract. Update promise text/tests."
  "C2" = "Wave C2 (P-51): finish Zod validation on the remaining mutating POST routes; add a test for each added schema."
  "C3" = "Wave C3 (P-55): implement the device-notification-controls contract or correct the promise to what ships. No fake controls."
  "C4" = "Wave C4 (P-57): remove products.costPrice and legacy private fields from public docs; keep admin-only access working."
  "C5" = "Wave C5 (P-71): make the admin system tabs show real reads or an honest 'not available' — no fake CPU/mem/DB metrics."
  "C6" = "Wave C6 (P-77): test-tooling residuals: emulator exclude completeness, git ls-files markdown scan, stale hash pins."
  "C7" = "Wave C7 (P-79/P-82/P-83/P-84/P-85): fix the code-side residuals and document the accepted ones."
  "C8" = "Wave C8 (P-42): build hygiene: R8/minify decision per lane, missing .xcscheme, AAB size work that does not break the boot budget."
  "D3" = "Wave D3: adversarial dispatch audit (Borzo/Shadowfax/in-house state machine, stale clocks, reconcilers); fix only real defects, with tests."
  "D1" = "Wave D1: adversarial money-path audit (payments, refunds, coupons, settlements, payouts, GST); fix only real defects, with tests."
  "D2" = "Wave D2: authz audit (rules + staff scope + identity pin + App Check enrolment; enforcement stays off); fix only real defects."
  "D4" = "Wave D4: customer/partner honesty audit (offline states, price drift, permission-denied, mock gates); fix only real defects."
  "D5" = "Wave D5: docs truth audit — every 'verified/delivered' sentence needs evidence; fix or downgrade, no softening."
  "E1" = "Wave E1 daily close-out: refresh ledger statuses, run all gates, report counts in references/two_day_state.md."
}

if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
if (-not (Test-Path $StateFile)) {
  @{ completed = @(); blocked = @(); cycle = 0 } | ConvertTo-Json | Set-Content -LiteralPath $StateFile -Encoding UTF8
}
$state = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json
function Save-State { param($s) $s | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $StateFile -Encoding UTF8 }

function CountDirty { param($dir)
  $out = & git -C $dir status --short 2>$null
  if (-not $out) { return 0 }
  return ($out | Measure-Object -Line).Lines
}

function RunGate { param($label, $workdir, $block)
  "--- gate: $label" | Out-File -Append -LiteralPath $script:Log
  Push-Location $workdir
  & $block
  $code = $LASTEXITCODE
  Pop-Location
  if ($code -ne 0) { "GATE FAILED: $label (exit $code)" | Out-File -Append -LiteralPath $script:Log }
  return $code
}

while ((Get-Date) -lt $Deadline) {
  # Never run two agy jobs at once; a live ledger/gap run gets up to 3h to finish.
  for ($i = 0; $i -lt 180; $i++) {
    if (-not (Get-Process agy -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Seconds 60
  }

  $item = $null
  foreach ($id in $Queue) {
    if (($state.completed -notcontains $id) -and ($state.blocked -notcontains $id)) { $item = $id; break }
  }
  if (-not $item) { "QUEUE EMPTY at $(Get-Date -Format s)" | Out-File -Append -LiteralPath (Join-Path $LogDir "driver.log"); break }

  $state.cycle = [int]$state.cycle + 1
  Save-State $state
  $script:Log = Join-Path $LogDir ("cycle-{0:d2}-{1}.log" -f $state.cycle, $item)
  "=== cycle $($state.cycle) item $item at $(Get-Date -Format s) ===" | Out-File -Append -LiteralPath $script:Log

  $prompt = "You are working unattended inside C:\Users\DELL\Desktop\Burgonomics.`nRead references\two_day_program.md (rules and queue).`nOne item only: $($ItemPrompts[$item])`nConstraints: free models only; no production deploys, no live orders/payments/bookings, no invented vendor facts; never weaken authz or fail-closed guards; keep the change small and tested. Do NOT commit or push. Run the targeted tests for what you touch and record exact counts in references\two_day_state.md. If an owner input is required, stop and write BLOCKED-OWNER with the exact ask."
  & $AgY --model gemini-helium --effort xhigh --mode accept-edits --add-dir $RepoRoot --dangerously-skip-permissions --log-file (Join-Path $LogDir "agy-$item.log") "--print=$prompt" *>> $script:Log
  $agyExit = $LASTEXITCODE
  "agy exit=$agyExit" | Out-File -Append -LiteralPath $script:Log
  if ($agyExit -ne 0) { Start-Sleep -Seconds 1800; continue }

  $ok = $true
  $rootDirty = CountDirty $RepoRoot
  $fnDirty = CountDirty (Join-Path $RepoRoot "functions")
  $ptDirty = CountDirty $Partner
  $cuDirty = CountDirty $Customer

  if ($rootDirty -gt 0) {
    $c = RunGate "root npm test" $RepoRoot { npm test *>> $script:Log }
    if ($c -ne 0) { $ok = $false }
  }
  if ($ok -and $fnDirty -gt 0) {
    $c = RunGate "functions build" (Join-Path $RepoRoot "functions") { npm run build *>> $script:Log }
    if ($c -ne 0) { $ok = $false }
    if ($ok) { $c = RunGate "functions tests" (Join-Path $RepoRoot "functions") { npm test *>> $script:Log }; if ($c -ne 0) { $ok = $false } }
  }
  if ($ok -and $ptDirty -gt 0) {
    $c = RunGate "partner typecheck" $Partner { npm run typecheck *>> $script:Log }; if ($c -ne 0) { $ok = $false }
    if ($ok) { $c = RunGate "partner lint" $Partner { npm run lint *>> $script:Log }; if ($c -ne 0) { $ok = $false } }
    if ($ok) { $c = RunGate "partner tests" $Partner { npm test *>> $script:Log }; if ($c -ne 0) { $ok = $false } }
  }
  if ($ok -and $cuDirty -gt 0) {
    $c = RunGate "customer tsc" $Customer { npx tsc -p tsconfig.json --noEmit *>> $script:Log }; if ($c -ne 0) { $ok = $false }
    if ($ok) { $c = RunGate "customer lint" $Customer { npm run lint *>> $script:Log }; if ($c -ne 0) { $ok = $false } }
    if ($ok) { $c = RunGate "customer tests" $Customer { npm test *>> $script:Log }; if ($c -ne 0) { $ok = $false } }
    if ($ok) { $c = RunGate "customer mobile build" $Customer { npm run build:mobile:staging *>> $script:Log }; if ($c -ne 0) { $ok = $false } }
    if ($ok) { $c = RunGate "customer mobile budget" $Customer { npm run test:budget:mobile *>> $script:Log }; if ($c -ne 0) { $ok = $false } }
  }

  if (-not $ok) {
    "GATE RED - stopping for review (item $item)" | Out-File -Append -LiteralPath $script:Log
    if ($state.blocked -notcontains $item) { $state.blocked += $item }
    Save-State $state
    break
  }

  foreach ($repo in @($RepoRoot, $Partner, $Customer)) {
    if ((CountDirty $repo) -gt 0) {
      git -C $repo add -A *>> $script:Log
      git -C $repo commit -m "chore(two-day): $item (auto, gates green)" *>> $script:Log
      if ($LASTEXITCODE -eq 0) { git -C $repo push *>> $script:Log }
    }
  }
  if ($state.completed -notcontains $item) { $state.completed += $item }
  Save-State $state
  "COMPLETED $item" | Out-File -Append -LiteralPath $script:Log
}

"DRIVER END at $(Get-Date -Format s)" | Out-File -Append -LiteralPath (Join-Path $LogDir "driver.log")
