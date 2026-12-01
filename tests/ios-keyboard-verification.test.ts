import assert from "node:assert/strict";
import test from "node:test";
import { keyboardDestinationReady, keyboardPhaseTimeout, keyboardPreviewPath, keyboardRequestAllowed, keyboardTestConfiguration } from "../scripts/verify-ios-keyboard.mjs";

test("keyboard harness serves synthetic GET assets and refuses real routes and writes", () => {
  for (const path of ["/", "/device-preview", "/_next/static/chunk.js", "/brand/icon.png", "/__nextjs_font/geist-latin.woff2", "/sw.js"]) assert.equal(keyboardRequestAllowed("GET", path), true);
  for (const path of ["/api/messages", "/api/auth/login", "/parent-portal", "/teacher-portal", "/billing", "/executives"]) assert.equal(keyboardRequestAllowed("GET", path), false);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(keyboardRequestAllowed(method, "/device-preview"), false);
  assert.match(keyboardPreviewPath("parent"), /screen=messages/);
  assert.match(keyboardPreviewPath("teacher"), /view=teacher/);
  assert.throws(() => keyboardPreviewPath("executive"));
});

test("only a matching disposable app gets a loopback configuration; original stays HTTPS", () => {
  for (const role of ["parent", "teacher"]) {
    const source = { appId: `com.brunerdigital.thebeesuite.${role}`, server: { url: "https://thebeesuite.io", appStartPath: role === "parent" ? "/parents" : "/teachers", cleartext: false }, ios: { webContentsDebuggingEnabled: false } };
    const before = structuredClone(source);
    const copy = keyboardTestConfiguration(source, role, 41739);
    assert.equal(copy.server.url, "http://localhost:41739");
    assert.equal(copy.server.appStartPath, undefined);
    assert.equal(copy.ios.webContentsDebuggingEnabled, false);
    assert.deepEqual(source, before);
    for (const port of [0, -1, 65536, NaN]) assert.throws(() => keyboardTestConfiguration(source, role, port));
    assert.throws(() => keyboardTestConfiguration(source, role === "parent" ? "teacher" : "parent", 41739));
  }
});

test("keyboard waits share the native deadline and reject exhausted time", () => {
  assert.equal(keyboardPhaseTimeout(1200, 5000, 1000), 200);
  assert.equal(keyboardPhaseTimeout(9000, 1000, 1000), 1000);
  assert.throws(() => keyboardPhaseTimeout(1000, 5000, 1000));
});

test("keyboard starts only when the exact available booted iOS simulator is eligible in the scheme", () => {
  const simulator = "3282E14E-9A18-45C3-8A0D-717EFADC5B6A";
  const list = { devices: { "iOS 26.5": [{ udid: simulator.toLowerCase(), isAvailable: true, state: "Booted" }] } };
  const candidate = `  { platform:iOS Simulator, arch:arm64, id:${simulator}, OS:26.5, name:Disposable }`;
  const placeholder = "  { platform:iOS Simulator, id:dvtdevice-DVTiOSDeviceSimulatorPlaceholder-iphonesimulator:placeholder, name:Any iOS Simulator Device }";
  assert.deepEqual(keyboardDestinationReady(list, candidate, simulator), { booted: true, eligible: true });
  assert.deepEqual(keyboardDestinationReady(list, placeholder, simulator), { booted: true, eligible: false });
  assert.deepEqual(keyboardDestinationReady(list, `Available destinations:\n${placeholder}\nIneligible destinations for the scheme:\n${candidate}`, simulator), { booted: true, eligible: false });
  assert.deepEqual(keyboardDestinationReady(list, candidate.replace("iOS Simulator", "iOS"), simulator), { booted: true, eligible: false });
  assert.deepEqual(keyboardDestinationReady(list, candidate.replace(simulator, simulator + "9"), simulator), { booted: true, eligible: false });
  for (const invalid of [{ state: "Shutdown" }, { isAvailable: false }, { udid: "some-other-device" }]) {
    const devices = { devices: { "iOS 26.5": [{ ...list.devices["iOS 26.5"][0], ...invalid }] } };
    assert.deepEqual(keyboardDestinationReady(devices, candidate, simulator), { booted: false, eligible: true });
  }
});
