#!/usr/bin/env node
// Mint a dashboard auth cookie for live QA (same JWT the login form issues).
// Usage: TOKEN=$(node scripts/qa/token.js)
"use strict";
const path = require("path");
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");

const dbPath = path.join(__dirname, "..", "..", "data", "app.sqlite");
const db = new Database(dbPath, { readonly: true });
const row = db.prepare("SELECT value FROM settings WHERE key = 'jwt_secret'").get();
if (!row || !row.value) {
    console.error("jwt_secret missing in settings");
    process.exit(1);
}
process.stdout.write(jwt.sign({ sub: "admin", role: "admin", ts: Date.now() }, row.value, { expiresIn: 3600 }));
