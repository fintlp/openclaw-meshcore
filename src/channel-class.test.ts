import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { resolveMeshcoreAccount } from "./accounts.js";
import {
  classifyMeshcoreChannelSecret,
  cleanMeshcoreChannelName,
  describeMeshcoreListenedChannels,
  formatMeshcoreOpenChannelWarning,
  labelMeshcoreChannel,
  MESHCORE_PUBLIC_CHANNEL_KEY_HEX,
  resolveMeshcoreAdmittedChannelIndexes,
  resolveMeshcoreAdmittedOpenChannels,
  type MeshcoreChannelLabel,
} from "./channel-class.js";
import { hexToBytes } from "./protocol.js";
import type { CoreConfig } from "./types.js";

// Vectors from meshcore-dev/MeshCore docs/companion_protocol.md.
const PUBLIC_KEY = hexToBytes(MESHCORE_PUBLIC_CHANNEL_KEY_HEX);
const HASHTAG_TEST_KEY = hexToBytes("9cd8fcf22a47333b591d96a2b848b73f");
const PRIVATE_KEY = hexToBytes("00112233445566778899aabbccddeeff");

function hashtagKey(name: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(name).digest().subarray(0, 16));
}

describe("classifyMeshcoreChannelSecret (#131)", () => {
  it("matches the documented public key (base64 izOH6cXN6mrJ5e26oRXNcg==)", () => {
    expect(Buffer.from(PUBLIC_KEY).toString("base64")).toBe("izOH6cXN6mrJ5e26oRXNcg==");
    expect(classifyMeshcoreChannelSecret({ name: "Public", secret: PUBLIC_KEY })).toBe("public-key");
  });

  it("detects the documented #test hashtag vector", () => {
    expect(hashtagKey("#test")).toEqual(HASHTAG_TEST_KEY);
    expect(classifyMeshcoreChannelSecret({ name: "#test", secret: HASHTAG_TEST_KEY })).toBe("hashtag");
  });

  it("detects a hashtag key when the slot name lacks the # or uses other case", () => {
    expect(classifyMeshcoreChannelSecret({ name: "test", secret: HASHTAG_TEST_KEY })).toBe("hashtag");
    expect(classifyMeshcoreChannelSecret({ name: "#Test", secret: HASHTAG_TEST_KEY })).toBe("hashtag");
    expect(classifyMeshcoreChannelSecret({ name: "#Mixed", secret: hashtagKey("#Mixed") })).toBe(
      "hashtag",
    );
  });

  it("detects a hashtag key from the raw name even when display cleanup would change it", () => {
    for (const raw of [" #spaced ", "#tab\there", "#" + "x".repeat(40)]) {
      const key = hashtagKey(raw);
      expect(classifyMeshcoreChannelSecret({ name: raw, secret: key })).toBe("hashtag");
      const label = labelMeshcoreChannel({ index: 1, name: raw, secret: key });
      expect(label.keyClass).toBe("hashtag");
      expect(label.access).toBe("open");
      expect(label.name).toBe(cleanMeshcoreChannelName(raw));
    }
    // NUL padding from the fixed 32 byte name field is ignored for hashing.
    expect(classifyMeshcoreChannelSecret({ name: "#test\u0000\u0000", secret: HASHTAG_TEST_KEY })).toBe(
      "hashtag",
    );
    expect(classifyMeshcoreChannelSecret({ name: 42, secret: HASHTAG_TEST_KEY })).toBe("private");
  });

  it("does not call a key hashtag-derived when it belongs to another name", () => {
    expect(classifyMeshcoreChannelSecret({ name: "#other", secret: HASHTAG_TEST_KEY })).toBe("private");
  });

  it("labels all-zero secrets as zero-secret and anything else as private", () => {
    expect(classifyMeshcoreChannelSecret({ name: "x", secret: new Uint8Array(16) })).toBe("zero-secret");
    expect(classifyMeshcoreChannelSecret({ name: "", secret: new Array(16).fill(0) })).toBe("zero-secret");
    expect(classifyMeshcoreChannelSecret({ name: "team", secret: PRIVATE_KEY })).toBe("private");
  });

  it("returns unknown for missing or malformed secrets and never throws", () => {
    const bad: unknown[] = [
      undefined,
      null,
      "8b3387e9c5cdea6ac9e5edbaa115cd72",
      42,
      {},
      new Uint8Array(0),
      new Uint8Array(15),
      new Uint8Array(32),
      [1, 2, 3],
      new Array(16).fill(256),
      new Array(16).fill(-1),
      new Array(16).fill(1.5),
      new Array(16).fill("1"),
      new Array(16),
      new Proxy([], {
        get() {
          throw new Error("boom");
        },
      }),
    ];
    for (const secret of bad) {
      expect(classifyMeshcoreChannelSecret({ name: "x", secret })).toBe("unknown");
    }
  });

  it("accepts other typed views of 16 bytes", () => {
    const buffer = Buffer.from(PUBLIC_KEY);
    expect(classifyMeshcoreChannelSecret({ name: "", secret: buffer })).toBe("public-key");
    const view = new DataView(PUBLIC_KEY.slice().buffer);
    expect(classifyMeshcoreChannelSecret({ name: "", secret: view })).toBe("public-key");
  });

  it("does not modify the caller's secret", () => {
    const secret = PRIVATE_KEY.slice();
    classifyMeshcoreChannelSecret({ name: "team", secret });
    expect(secret).toEqual(PRIVATE_KEY);
  });
});

describe("labelMeshcoreChannel (#131)", () => {
  it("returns only index, name, keyClass and access", () => {
    const label = labelMeshcoreChannel({ index: 3, name: "team", secret: PRIVATE_KEY });
    expect(label).toEqual({ index: 3, name: "team", keyClass: "private", access: "private" });
    expect(JSON.stringify(label)).not.toContain("00112233");
  });

  it("maps open classes to access open and unknown to unknown", () => {
    expect(labelMeshcoreChannel({ index: 0, name: "Public", secret: PUBLIC_KEY }).access).toBe("open");
    expect(labelMeshcoreChannel({ index: 1, name: "#test", secret: HASHTAG_TEST_KEY }).access).toBe(
      "open",
    );
    expect(labelMeshcoreChannel({ index: 2, name: "z", secret: new Uint8Array(16) }).access).toBe("open");
    expect(labelMeshcoreChannel({ index: 4, name: "z", secret: undefined }).access).toBe("unknown");
  });

  it("cleans names from the node", () => {
    expect(cleanMeshcoreChannelName("Public\u0000\u0000")).toBe("Public");
    expect(cleanMeshcoreChannelName("  a\nb\u0007 ")).toBe("ab");
    expect(cleanMeshcoreChannelName(undefined)).toBe("");
    expect(cleanMeshcoreChannelName(42)).toBe("");
    expect(cleanMeshcoreChannelName("x".repeat(100))).toHaveLength(32);
  });
});

const LABELS: MeshcoreChannelLabel[] = [
  { index: 0, name: "Public", keyClass: "public-key", access: "open" },
  { index: 1, name: "#test", keyClass: "hashtag", access: "open" },
  { index: 2, name: "team", keyClass: "private", access: "private" },
  { index: 3, name: "zeros", keyClass: "zero-secret", access: "open" },
];

function cfgWith(meshcore: Record<string, unknown>): CoreConfig {
  return { channels: { meshcore: { host: "192.0.2.10", ...meshcore } } } as unknown as CoreConfig;
}

function admittedOpen(meshcore: Record<string, unknown>): number[] {
  const cfg = cfgWith(meshcore);
  const account = resolveMeshcoreAccount({ cfg });
  return resolveMeshcoreAdmittedOpenChannels({ cfg, account, labels: LABELS }).map((l) => l.index);
}

describe("admitted open channels (#131)", () => {
  it("admits nothing when groupPolicy is disabled (the default)", () => {
    expect(admittedOpen({ channels: [0, 1, 2, 3] })).toEqual([]);
    expect(admittedOpen({ channels: [0, 1, 2, 3], groupPolicy: "disabled" })).toEqual([]);
  });

  it("with groupPolicy open, reports every listened open channel", () => {
    expect(admittedOpen({ channels: [0, 1, 2, 3], groupPolicy: "open" })).toEqual([0, 1, 3]);
    expect(admittedOpen({ channels: [2], groupPolicy: "open" })).toEqual([]);
    // Default listened channel is 0.
    expect(admittedOpen({ groupPolicy: "open" })).toEqual([0]);
  });

  it("with groupPolicy allowlist, reports only allowlisted and enabled channels", () => {
    expect(
      admittedOpen({
        channels: [0, 1, 2, 3],
        groupPolicy: "allowlist",
        groups: { "channel:1": {}, "channel:2": {}, "channel:3": { enabled: false } },
      }),
    ).toEqual([1]);
    expect(
      admittedOpen({ channels: [0, 2], groupPolicy: "allowlist", groups: { "*": {} } }),
    ).toEqual([0]);
    expect(admittedOpen({ channels: [0], groupPolicy: "allowlist" })).toEqual([]);
  });

  it("returns nothing when no labels are known", () => {
    const cfg = cfgWith({ groupPolicy: "open" });
    const account = resolveMeshcoreAccount({ cfg });
    expect(resolveMeshcoreAdmittedOpenChannels({ cfg, account, labels: undefined })).toEqual([]);
    expect(resolveMeshcoreAdmittedChannelIndexes({ cfg, account })).toEqual([0]);
  });

  it("describes listened channels for status with admitted flags and openGroups", () => {
    const cfg = cfgWith({
      channels: [0, 2],
      groupPolicy: "allowlist",
      groups: { "channel:0": {}, "channel:2": {} },
    });
    const account = resolveMeshcoreAccount({ cfg });
    expect(describeMeshcoreListenedChannels({ cfg, account, labels: LABELS })).toEqual({
      channels: [
        { target: "channel:0", name: "Public", access: "open", keyClass: "public-key", admitted: true },
        { target: "channel:2", name: "team", access: "private", keyClass: "private", admitted: true },
      ],
      openGroups: ["channel:0"],
    });
  });
});

describe("unknown channels fail closed for warnings (#131 review)", () => {
  const WITH_UNKNOWN: MeshcoreChannelLabel[] = [
    ...LABELS,
    { index: 4, name: "odd", keyClass: "unknown", access: "unknown" },
  ];

  it("warns about admitted unknown channels and lists them in openGroups", () => {
    const cfg = cfgWith({ channels: [2, 4], groupPolicy: "open" });
    const account = resolveMeshcoreAccount({ cfg });
    expect(
      resolveMeshcoreAdmittedOpenChannels({ cfg, account, labels: WITH_UNKNOWN }).map((l) => l.index),
    ).toEqual([4]);
    expect(describeMeshcoreListenedChannels({ cfg, account, labels: WITH_UNKNOWN }).openGroups).toEqual([
      "channel:4",
    ]);
  });

  it("does not warn about unknown channels the group policy does not admit", () => {
    const cfg = cfgWith({ channels: [4] });
    const account = resolveMeshcoreAccount({ cfg });
    expect(resolveMeshcoreAdmittedOpenChannels({ cfg, account, labels: WITH_UNKNOWN })).toEqual([]);
  });

  it("uses its own wording that does not claim a known key", () => {
    const line = formatMeshcoreOpenChannelWarning("default", WITH_UNKNOWN[4]!);
    expect(line).toBe(
      '[default] channel:4 "odd" has a key the plugin could not read, so it is treated as open: any node in range may be able to read it and post here as any sender. Group messages stay receive-only.',
    );
    expect(line).not.toMatch(/\u2014/);
  });
});

describe("formatMeshcoreOpenChannelWarning (#131)", () => {
  it("names the channel and the reason, in plain text without key material or em dashes", () => {
    const line = formatMeshcoreOpenChannelWarning("default", LABELS[1]!);
    expect(line).toBe(
      '[default] channel:1 "#test" is open: it uses a key derived from its hashtag name, so any node in range can read it and post here as any sender. Group messages stay receive-only.',
    );
    for (const label of LABELS) {
      const text = formatMeshcoreOpenChannelWarning("default", label);
      expect(text).not.toMatch(/\u2014/);
      expect(text).not.toContain(MESHCORE_PUBLIC_CHANNEL_KEY_HEX);
    }
  });
});
