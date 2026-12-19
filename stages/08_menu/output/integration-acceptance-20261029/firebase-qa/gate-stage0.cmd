@echo off
cd /d "stages\08_menu\output\integration-acceptance-20261029\firebase-qa" && node .\rules-money-ownership.emulator.test.mjs "firestore.rules" gate "stages\08_menu\output\integration-acceptance-20261029\firebase-qa\logs\gate-stage0-root.json" stage0-root-policy

