@echo off
cd /d "stages\08_menu\output\integration-acceptance-20261029\firebase-qa\temp-rules-suite"
copy /Y ".swarm-worktrees\backend-email-contract-20261029\firestore.rules" "firestore.rules" >nul
set CI=true
set FIRESTORE_EMULATOR_PORT=8166
set RULES_SRC=
call "burgonomics-foundation-core\node_modules\.bin\vitest.cmd" run --config vitest.config.ts

