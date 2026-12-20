#!/usr/bin/env bash
# Packs the built npm tarball into an isolated temp project and runs ESM + require(esm) smoke tests.

set -euo pipefail

ROOT_DIR=$(pwd)
TEST_DIR=""
TARBALL=""

cleanup() {
  cd "$ROOT_DIR" || true
  if [ -n "$TEST_DIR" ] && [ -d "$TEST_DIR" ]; then
    rm -rf "$TEST_DIR"
  fi
  if [ -n "$TARBALL" ] && [ -f "$ROOT_DIR/$TARBALL" ]; then
    rm -f "$ROOT_DIR/$TARBALL"
  fi
}

trap cleanup EXIT

echo "Building package..."
npm run build

echo "Packing package..."
TARBALL=$(npm pack --quiet | tail -n 1)

TEST_DIR=$(mktemp -d)
cd "$TEST_DIR"

npm init -y > /dev/null
npm install "$ROOT_DIR/$TARBALL" --ignore-scripts > /dev/null

echo "Running ESM smoke test..."
node --input-type=module -e '
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import SteamWeb, { ERRORS, SteamWebError } from "@steamlab/steam-web";

assert.equal(typeof SteamWeb, "function", "SteamWeb default export missing");
assert.equal(typeof SteamWebError, "function", "SteamWebError export missing");
assert.equal(typeof ERRORS, "object", "ERRORS export missing");

const pkgDir = resolve("node_modules/@steamlab/steam-web");
const pkg = JSON.parse(readFileSync(resolve(pkgDir, "package.json"), "utf8"));
assert.ok(pkg.name && pkg.version && pkg.main && pkg.types, "package.json metadata incomplete");
assert.ok(existsSync(resolve(pkgDir, pkg.types)), `Missing type definitions: ${pkg.types}`);

const expectedMethods = [
  "setSession",
  "login",
  "logout",
  "getFarmableGames",
  "getAvatarFrame",
  "getCardsInventory",
  "changeAvatar",
  "clearAliases",
  "changePrivacy",
];
const protoMethods = Object.getOwnPropertyNames(SteamWeb.prototype);
for (const method of expectedMethods) {
  assert.ok(protoMethods.includes(method), `Missing public method: ${method}`);
}

console.log(`ESM smoke test passed for ${pkg.name}@${pkg.version}`);
'

echo "Running require(esm) smoke test..."
node -e '
const assert = require("node:assert/strict");
const mod = require("@steamlab/steam-web");
assert.equal(typeof mod.default, "function", "default SteamWeb export missing under require()");
assert.equal(typeof mod.SteamWebError, "function", "SteamWebError missing under require()");
assert.equal(typeof mod.ERRORS, "object", "ERRORS missing under require()");
console.log("require(esm) smoke test passed");
'

echo "Package tests passed!"
