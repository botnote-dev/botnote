import { describe, expect, it } from "vitest";
import { canFollow, redirectTarget } from "../oauthRedirect";

describe("redirectTarget", () => {
  it("names a website by its host", () => {
    expect(redirectTarget("https://claude.ai/api/mcp/auth_callback")).toEqual({ kind: "site", label: "claude.ai" });
    expect(redirectTarget("https://chat.example.com:8443/cb?x=1")).toEqual({
      kind: "site",
      label: "chat.example.com:8443"
    });
  });

  it("says when the answer goes to an app on this computer", () => {
    for (const uri of ["http://localhost:53682/callback", "http://127.0.0.1:6274/oauth/callback", "http://[::1]:9000/cb"]) {
      const target = redirectTarget(uri);
      expect(target.kind, uri).toBe("this-computer");
      expect(target.label, uri).toContain(new URL(uri).host);
    }
  });

  it("does not take a name that merely starts like this computer for it", () => {
    expect(redirectTarget("https://localhost.example.com/cb").kind).toBe("site");
    expect(redirectTarget("https://127.0.0.1.example.com/cb").label).toBe("127.0.0.1.example.com");
  });

  it("cuts a long host name from the front, never from the end", () => {
    const host = `claude.ai.${"a".repeat(60)}.evil.example`;
    const { label } = redirectTarget(`https://${host}/cb`);
    expect(label).toHaveLength(48);
    expect(label.startsWith("…")).toBe(true);
    expect(label.endsWith(".evil.example")).toBe(true);
    const fits = `${"b".repeat(34)}.evil.example`;
    expect(redirectTarget(`https://${fits}/cb`).label).toBe(fits);
  });

  it("shows the whole address of an app with a scheme of its own, less its query", () => {
    expect(redirectTarget("cursor://anysphere.cursor-mcp/oauth/callback?x=1")).toEqual({
      kind: "app",
      label: "an app on this device (cursor://anysphere.cursor-mcp/oauth/callback)"
    });
    // A scheme that hands a web address to something else hides nothing.
    expect(redirectTarget("some-browser:https://evil.example/cb").label).toBe(
      "an app on this device (some-browser:https://evil.example/cb)"
    );
    expect(redirectTarget("com.example.app:/oauth2redirect").label).toBe(
      "an app on this device (com.example.app:/oauth2redirect)"
    );
  });

  it("shows what it cannot read as it is", () => {
    expect(redirectTarget("not a url")).toEqual({ kind: "app", label: "not a url" });
  });
});

describe("canFollow", () => {
  it("follows websites, this computer and app schemes", () => {
    for (const uri of ["https://claude.ai/cb?code=1", "http://localhost:1/cb", "cursor://x/cb?code=1"]) {
      expect(canFollow(uri), uri).toBe(true);
    }
  });

  it("never follows an address that would run or show content here", () => {
    for (const uri of ["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,x", "vbscript:x", "blob:https://a/b", "file:///etc/passwd", "filesystem:https://a/temporary/x", "about:blank", "view-source:https://a/", "", "//host/x"]) {
      expect(canFollow(uri), uri).toBe(false);
    }
  });
});
