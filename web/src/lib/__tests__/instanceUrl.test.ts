import { describe, expect, it } from "vitest";
import { DEFAULT_LOCAL_URL, localDaemonUrl } from "../instanceUrl";

describe("localDaemonUrl", () => {
  it("uses the port the page was loaded from on loopback", () => {
    expect(localDaemonUrl({ protocol: "http:", hostname: "127.0.0.1", port: "4305" })).toBe(
      "http://127.0.0.1:4305"
    );
    expect(localDaemonUrl({ protocol: "http:", hostname: "localhost", port: "5000" })).toBe(
      "http://127.0.0.1:5000"
    );
  });

  it("is the default for an instance on the default port", () => {
    expect(localDaemonUrl({ protocol: "http:", hostname: "localhost", port: "4280" })).toBe(DEFAULT_LOCAL_URL);
  });

  it("keeps the default when the daemon's port is not visible", () => {
    expect(localDaemonUrl({ protocol: "https:", hostname: "notes.example.com", port: "" })).toBe(
      DEFAULT_LOCAL_URL
    );
  });
});
