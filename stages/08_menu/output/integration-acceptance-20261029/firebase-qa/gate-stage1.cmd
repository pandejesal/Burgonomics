@echo off
cd /d "stages\08_menu\output\integration-acceptance-20261029\firebase-qa" && node .\rules-money-ownership.emulator.test.mjs ".swarm-worktrees\backend-email-contract-20261029\firestore.rules" gate "stages\08_menu\output\integration-acceptance-20261029\firebase-qa\logs\gate-stage1-candidate.json" stage1-candidate-masked

