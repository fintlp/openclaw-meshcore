import { describe, expect, it } from "vitest";
import fs from "node:fs";
import Ajv from "ajv";
import { buildManifest } from "../scripts/manifest-builder.js";
import { materializeWithHostValidator } from "../tests/host-plugin-schema-validator.js";
import { meshcorePlugin } from "./channel.js";
import { MeshcoreAccountSchema, MeshcoreChannelConfigSchema, MeshcoreConfigSchema } from "./config-schema.js";
import { meshcoreChannelConfigUiHints } from "./config-ui-hints.js";
import type { CoreConfig } from "./types.js";

function expectValidConfig(result: ReturnType<typeof MeshcoreConfigSchema.safeParse>) {
  expect(result.success).toBe(true);
  if (!result.success) {
    throw new Error("expected config to be valid");
  }
  return result.data;
}

function expectInvalidConfig(result: ReturnType<typeof MeshcoreConfigSchema.safeParse>) {
  expect(result.success).toBe(false);
  if (result.success) {
    throw new Error("expected config to be invalid");
  }
  return result.error.issues;
}

function sortedKeys(obj: Record<string, unknown>): string[] {
  return Object.keys(obj).sort();
}

const expectedAdvertConfig = {
  advertOnConnect: {
    default: false,
    type: "boolean",
  },
  advertIntervalHours: {
    default: 0,
    type: "number",
    minimum: 0,
  },
  advertScope: {
    default: "zero-hop",
    type: "string",
    enum: ["zero-hop", "flood"],
  },
} as const;

const expectedNewConfig = {
  chunkNumbering: {
    default: true,
    type: "boolean",
  },
  commandRepliesEnabled: {
    default: true,
    type: "boolean",
  },
  contactBookMaxEntries: {
    default: 500,
    type: "integer",
    minimum: 0,
  },
  contactBookExpiryDays: {
    default: 30,
    type: "integer",
    minimum: 0,
    maximum: 3650,
  },
} as const;

type AdvertConfigKey = keyof typeof expectedAdvertConfig;
type NewConfigKey = keyof typeof expectedNewConfig;

const expectedSendPacingDefaults = {
  enabled: true,
  mode: "ack",
  minDelayMs: 200,
  maxDelayMs: 5000,
  airtimeMargin: 1.25,
  ackTimeoutMs: 6000,
  defaultSf: 8,
  defaultBw: 62500,
  defaultCr: 8,
};

const expectedSendPacingKeys = Object.keys(expectedSendPacingDefaults);

function getSendPacingCopies(manifest: Record<string, unknown>) {
  const manifestProperties = (manifest.channelConfigs as Record<string, Record<string, unknown>>)
    ?.meshcore?.schema?.properties as Record<string, unknown> | undefined;
  if (!manifestProperties) return { root: undefined, account: undefined };
  const rootPacing = manifestProperties.sendPacing as Record<string, unknown> | undefined;
  const accountPacing = (manifestProperties.accounts as Record<string, unknown> | undefined)
    ?.additionalProperties?.properties?.sendPacing as Record<string, unknown> | undefined;
  return { root: rootPacing, account: accountPacing };
}

/**
 * Drift-guard helper: returns a list of human-readable issues when the
 * committed/generated manifest diverges from the zod/canonical source of truth.
 * Never writes to disk.
 */
function getAdvertConfigCopies(
  properties: Record<string, unknown>,
): Record<AdvertConfigKey, Record<string, unknown>> | undefined {
  const result = {} as Record<AdvertConfigKey, Record<string, unknown>>;
  for (const key of Object.keys(expectedAdvertConfig) as AdvertConfigKey[]) {
    const value = properties[key];
    if (!value || typeof value !== "object") {
      return undefined;
    }
    result[key] = value as Record<string, unknown>;
  }
  return result;
}

function getNewConfigCopies(
  properties: Record<string, unknown>,
): Record<NewConfigKey, Record<string, unknown>> | undefined {
  const result = {} as Record<NewConfigKey, Record<string, unknown>>;
  for (const key of Object.keys(expectedNewConfig) as NewConfigKey[]) {
    const value = properties[key];
    if (!value || typeof value !== "object") {
      return undefined;
    }
    result[key] = value as Record<string, unknown>;
  }
  return result;
}

function checkConfigCopiesDrift<
  K extends string,
  T extends Record<K, { default: unknown; type: string; minimum?: number; enum?: readonly string[] }>,
>({
  expected,
  rootCopy,
  accountCopy,
  uiHints,
  zodDefaults,
}: {
  expected: T;
  rootCopy: Record<K, Record<string, unknown>> | undefined;
  accountCopy: Record<K, Record<string, unknown>> | undefined;
  uiHints: Record<string, { label?: string; help?: string }>;
  zodDefaults: Record<K, unknown> | undefined;
}): string[] {
  const issues: string[] = [];

  for (const key of Object.keys(expected) as K[]) {
    const hint = uiHints[key];
    if (!hint) {
      issues.push(`missing config-ui-hint for ${key}`);
      continue;
    }
    if (typeof hint.label !== "string" || hint.label.length === 0) {
      issues.push(`config-ui-hint ${key} missing label`);
    }
    if (typeof hint.help !== "string" || hint.help.length === 0) {
      issues.push(`config-ui-hint ${key} missing help`);
    }
  }

  for (const copyName of ["root", "account"] as const) {
    const copy = copyName === "root" ? rootCopy : accountCopy;
    for (const key of Object.keys(expected) as K[]) {
      const expectedSpec = expected[key];
      const actual = copy?.[key];
      if (!actual) {
        issues.push(`${copyName} ${key} missing`);
        continue;
      }

      // Defaults live on the root only: the host fills schema defaults into
      // the resolved config, so an account default would block inheritance.
      const expectedDefault = copyName === "root" ? expectedSpec.default : undefined;
      if (actual.default !== expectedDefault) {
        issues.push(
          `${copyName} ${key} default mismatch: expected ${JSON.stringify(expectedDefault)}, got ${JSON.stringify(actual.default)}`,
        );
      }
      if (actual.type !== expectedSpec.type) {
        issues.push(
          `${copyName} ${key} type mismatch: expected ${JSON.stringify(expectedSpec.type)}, got ${JSON.stringify(actual.type)}`,
        );
      }
      if ("minimum" in expectedSpec && actual.minimum !== expectedSpec.minimum) {
        issues.push(
          `${copyName} ${key} minimum mismatch: expected ${JSON.stringify(expectedSpec.minimum)}, got ${JSON.stringify(actual.minimum)}`,
        );
      }
      if ("enum" in expectedSpec) {
        const actualEnum = actual.enum;
        if (
          !Array.isArray(actualEnum) ||
          JSON.stringify([...actualEnum].sort()) !== JSON.stringify([...expectedSpec.enum].sort())
        ) {
          issues.push(
            `${copyName} ${key} enum mismatch: expected ${JSON.stringify(expectedSpec.enum)}, got ${JSON.stringify(actualEnum)}`,
          );
        }
      }
      if (zodDefaults) {
        const zodDefault = zodDefaults[key];
        if (zodDefault !== expectedSpec.default) {
          issues.push(
            `zod default for ${key} mismatch: expected ${JSON.stringify(expectedSpec.default)}, got ${JSON.stringify(zodDefault)}`,
          );
        }
      }
    }
  }

  for (const key of Object.keys(expected) as K[]) {
    const { default: _rootDefault, ...rootShape } = rootCopy?.[key] ?? {};
    if (JSON.stringify(rootShape) !== JSON.stringify(accountCopy?.[key])) {
      issues.push(`root/account ${key} mismatch`);
    }
  }

  return issues;
}

function checkAdvertConfigDrift(manifest: Record<string, unknown>): string[] {
  const issues: string[] = [];

  const meshcoreSchema = (manifest.channelConfigs as Record<string, Record<string, unknown>> | undefined)
    ?.meshcore?.schema as Record<string, unknown> | undefined;
  if (!meshcoreSchema) {
    return ["missing channelConfigs.meshcore.schema"];
  }

  const rootProperties = meshcoreSchema.properties as Record<string, unknown> | undefined;
  const accountProperties = (
    (rootProperties?.accounts as Record<string, unknown> | undefined)
      ?.additionalProperties as Record<string, unknown> | undefined
  )?.properties as Record<string, unknown> | undefined;

  if (!rootProperties) {
    issues.push("missing root schema properties");
  }
  if (!accountProperties) {
    issues.push("missing account schema properties");
  }
  if (!rootProperties || !accountProperties) {
    return issues;
  }

  const rootAdvert = getAdvertConfigCopies(rootProperties);
  const accountAdvert = getAdvertConfigCopies(accountProperties);
  if (!rootAdvert) {
    issues.push("root advert config missing or malformed");
  }
  if (!accountAdvert) {
    issues.push("account advert config missing or malformed");
  }
  if (!rootAdvert || !accountAdvert) {
    return issues;
  }

  // Zod defaults.
  const zodParsed = MeshcoreConfigSchema.safeParse({ host: "192.168.1.10" });
  const zodDefaults = zodParsed.success
    ? {
        advertOnConnect: zodParsed.data.advertOnConnect,
        advertIntervalHours: zodParsed.data.advertIntervalHours,
        advertScope: zodParsed.data.advertScope,
      }
    : undefined;
  if (!zodDefaults) {
    issues.push("could not parse zod defaults for advert config");
  }

  const advertIssues = checkConfigCopiesDrift({
    expected: expectedAdvertConfig,
    rootCopy: rootAdvert,
    accountCopy: accountAdvert,
    uiHints: meshcoreChannelConfigUiHints,
    zodDefaults,
  });
  issues.push(...advertIssues);

  return issues;
}

function checkNewConfigDrift(manifest: Record<string, unknown>): string[] {
  const issues: string[] = [];

  const meshcoreSchema = (manifest.channelConfigs as Record<string, Record<string, unknown> | undefined>)
    ?.meshcore?.schema as Record<string, unknown> | undefined;
  if (!meshcoreSchema) {
    return ["missing channelConfigs.meshcore.schema"];
  }

  const rootProperties = meshcoreSchema.properties as Record<string, unknown> | undefined;
  const accountProperties = (
    (rootProperties?.accounts as Record<string, unknown> | undefined)
      ?.additionalProperties as Record<string, unknown> | undefined
  )?.properties as Record<string, unknown> | undefined;

  if (!rootProperties) {
    issues.push("missing root schema properties");
  }
  if (!accountProperties) {
    issues.push("missing account schema properties");
  }
  if (!rootProperties || !accountProperties) {
    return issues;
  }

  const rootNew = getNewConfigCopies(rootProperties);
  const accountNew = getNewConfigCopies(accountProperties);
  if (!rootNew) {
    issues.push("root new config missing or malformed");
  }
  if (!accountNew) {
    issues.push("account new config missing or malformed");
  }
  if (!rootNew || !accountNew) {
    return issues;
  }

  const zodParsed = MeshcoreConfigSchema.safeParse({ host: "192.168.1.10" });
  const zodDefaults = zodParsed.success
    ? {
        chunkNumbering: zodParsed.data.chunkNumbering,
        commandRepliesEnabled: zodParsed.data.commandRepliesEnabled,
        contactBookMaxEntries: zodParsed.data.contactBookMaxEntries,
        contactBookExpiryDays: zodParsed.data.contactBookExpiryDays,
      }
    : undefined;
  if (!zodDefaults) {
    issues.push("could not parse zod defaults for new config");
  }

  return checkConfigCopiesDrift({
    expected: expectedNewConfig,
    rootCopy: rootNew,
    accountCopy: accountNew,
    uiHints: meshcoreChannelConfigUiHints,
    zodDefaults,
  });
}

function checkManifestDrift(manifest: Record<string, unknown>): string[] {
  const issues: string[] = [];

  const meshcore = (manifest.channelConfigs as Record<string, Record<string, unknown> | undefined>)
    ?.meshcore;
  if (!meshcore) {
    return ["missing channelConfigs.meshcore"];
  }

  const manifestProperties = meshcore.schema?.properties as Record<string, unknown> | undefined;
  if (!manifestProperties) {
    return ["missing channelConfigs.meshcore.schema.properties"];
  }

  const accountProperties = (manifestProperties.accounts as Record<string, unknown> | undefined)
    ?.additionalProperties?.properties as Record<string, unknown> | undefined;
  if (!accountProperties) {
    return ["missing channelConfigs.meshcore.schema.properties.accounts.additionalProperties.properties"];
  }

  // 1. Zod and manifest must agree on root keys.
  const zodRootKeys = sortedKeys(MeshcoreConfigSchema.shape);
  const manifestRootKeys = sortedKeys(manifestProperties);
  const missingRootKeys = zodRootKeys.filter((k) => !manifestProperties.hasOwnProperty(k));
  const extraRootKeys = manifestRootKeys.filter((k) => !zodRootKeys.includes(k));
  if (missingRootKeys.length > 0) {
    issues.push(`manifest root missing keys: ${missingRootKeys.join(", ")}`);
  }
  if (extraRootKeys.length > 0) {
    issues.push(`manifest root unexpected extra keys: ${extraRootKeys.join(", ")}`);
  }

  // 2. Zod and manifest must agree on account keys.
  const zodAccountKeys = sortedKeys(MeshcoreAccountSchema.shape);
  const manifestAccountKeys = sortedKeys(accountProperties);
  const missingAccountKeys = zodAccountKeys.filter((k) => !accountProperties.hasOwnProperty(k));
  const extraAccountKeys = manifestAccountKeys.filter((k) => !zodAccountKeys.includes(k));
  if (missingAccountKeys.length > 0) {
    issues.push(`manifest account missing keys: ${missingAccountKeys.join(", ")}`);
  }
  if (extraAccountKeys.length > 0) {
    issues.push(`manifest account unexpected extra keys: ${extraAccountKeys.join(", ")}`);
  }

  // 3. Both manifest copies must be identical for the shared fields.
  const sharedRootKeys = manifestRootKeys.filter((k) => k !== "accounts" && k !== "defaultAccount");
  if (JSON.stringify(sharedRootKeys) !== JSON.stringify(manifestAccountKeys)) {
    issues.push("manifest root/account shared keys mismatch");
  }

  // 4. advert config defaults/shape across zod, manifest, and UI hints.
  issues.push(...checkAdvertConfigDrift(manifest));

  // 5. new batch-3 config keys (chunkNumbering, commandRepliesEnabled,
  //    contactBookMaxEntries) across all four config surfaces.
  issues.push(...checkNewConfigDrift(manifest));

  // 5. sendPacing shape and defaults across both copies.
  const { root: rootPacing, account: accountPacing } = getSendPacingCopies(manifest);
  if (!rootPacing) {
    issues.push("missing root sendPacing");
  }
  if (!accountPacing) {
    issues.push("missing account sendPacing");
  }
  if (!rootPacing || !accountPacing) {
    return issues;
  }
  const { default: _rootPacingDefault, ...rootPacingShape } = rootPacing;
  if (JSON.stringify(rootPacingShape) !== JSON.stringify(accountPacing)) {
    issues.push("root sendPacing differs from account sendPacing");
  }

  for (const [copyName, pacingObj] of [
    ["root sendPacing", rootPacing],
    ["account sendPacing", accountPacing],
  ] as const) {
    const properties = pacingObj.properties as Record<string, { default?: unknown }> | undefined;
    if (!properties) {
      issues.push(`${copyName} missing properties`);
      continue;
    }
    const missing = expectedSendPacingKeys.filter((k) => !properties.hasOwnProperty(k));
    const extra = Object.keys(properties).filter((k) => !expectedSendPacingKeys.includes(k));
    if (missing.length > 0) {
      issues.push(`${copyName} missing keys: ${missing.join(", ")}`);
    }
    if (extra.length > 0) {
      issues.push(`${copyName} unexpected extra keys: ${extra.join(", ")}`);
    }

    // Object-level default: root only (an account default would block inheritance).
    const expectedObjectDefault = copyName === "root sendPacing" ? expectedSendPacingDefaults : undefined;
    if (JSON.stringify(pacingObj.default) !== JSON.stringify(expectedObjectDefault)) {
      issues.push(`${copyName} object-level default mismatch`);
    }

    // Per-property defaults.
    for (const key of expectedSendPacingKeys) {
      const expected = expectedSendPacingDefaults[key as keyof typeof expectedSendPacingDefaults];
      const actual = properties[key]?.default;
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        issues.push(
          `${copyName} default for ${key} mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        );
      }
    }
  }

  return issues;
}

// Drift-guard: the three new advert keys must be consistent across the zod
// schema, canonical JSON schema, generated manifest, and UI hints.
it("advert config is consistent across all four config surfaces", () => {
  const manifest = JSON.parse(fs.readFileSync("./openclaw.plugin.json", "utf8"));
  const issues = checkAdvertConfigDrift(manifest);
  expect(issues).toEqual([]);
});

describe("meshcore config schema", () => {
  it("accepts basic config", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        port: 5000,
        channels: [0],
      }),
    );

    expect(config.host).toBe("192.168.1.10");
    expect(config.port).toBe(5000);
    expect(config.transport).toBe("tcp");
    expect(config.channels).toEqual([0]);
  });

  it("defaults groupPolicy to disabled", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
      }),
    );
    expect(config.groupPolicy).toBe("disabled");
  });

  it("accepts logInboundMessageContent opt-in", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        logInboundMessageContent: true,
      }),
    );
    expect(config.logInboundMessageContent).toBe(true);
  });

  it("accepts advertLat/advertLon overrides", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        advertLat: 48.8589,
        advertLon: 2.2945,
      }),
    );
    expect(config.advertLat).toBe(48.8589);
    expect(config.advertLon).toBe(2.2945);
  });

  it("rejects advertLat outside -90..90", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        advertLat: 91,
        advertLon: 2.2945,
      }),
    );
    expect(issues.some((issue) => issue.path.join(".") === "advertLat")).toBe(true);
  });

  it("rejects advertLon outside -180..180", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        advertLat: 48.8589,
        advertLon: 181,
      }),
    );
    expect(issues.some((issue) => issue.path.join(".") === "advertLon")).toBe(true);
  });

  it("defaults groupMonitorMode to digest", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
      }),
    );
    expect(config.groupMonitorMode).toBe("digest");
  });

  it("defaults advertOnConnect to false, advertIntervalHours to 0, advertScope to zero-hop", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
      }),
    );
    expect(config.advertOnConnect).toBe(false);
    expect(config.advertIntervalHours).toBe(0);
    expect(config.advertScope).toBe("zero-hop");
  });

  it("accepts advert config overrides", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        advertOnConnect: true,
        advertIntervalHours: 6,
        advertScope: "flood",
      }),
    );
    expect(config.advertOnConnect).toBe(true);
    expect(config.advertIntervalHours).toBe(6);
    expect(config.advertScope).toBe("flood");
  });

  it("clamps advertIntervalHours below 1 up to 1", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        advertIntervalHours: 0.5,
      }),
    );
    expect(config.advertIntervalHours).toBe(1);
  });

  it("preserves advertIntervalHours=0 as disabled", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        advertIntervalHours: 0,
      }),
    );
    expect(config.advertIntervalHours).toBe(0);
  });

  it("rejects negative advertIntervalHours", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        advertIntervalHours: -1,
      }),
    );
    expect(issues.some((issue) => issue.path.join(".") === "advertIntervalHours")).toBe(true);
  });

  it("rejects invalid advertScope", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        advertScope: "mesh-wide",
      }) as ReturnType<typeof MeshcoreConfigSchema.safeParse>,
    );
    expect(issues.some((issue) => issue.path.join(".") === "advertScope")).toBe(true);
  });

  it("accepts groupMonitorMode session", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        groupMonitorMode: "session",
      }),
    );
    expect(config.groupMonitorMode).toBe("session");
  });

  it("rejects invalid groupMonitorMode", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        groupMonitorMode: "alerts",
      }) as ReturnType<typeof MeshcoreConfigSchema.safeParse>,
    );
    expect(issues.some((issue) => issue.path.join(".") === "groupMonitorMode")).toBe(true);
  });

  it('rejects dmPolicy="open" without allowFrom "*"', () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        dmPolicy: "open",
        allowFrom: ["!aabbccdd1122"],
      }),
    );

    expect(issues[0]?.path.join(".")).toBe("allowFrom");
  });

  it('accepts dmPolicy="open" with allowFrom "*"', () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        dmPolicy: "open",
        allowFrom: ["*"],
      }),
    );

    expect(config.dmPolicy).toBe("open");
  });

  it("accepts numeric allowFrom entries", () => {
    const parsed = MeshcoreConfigSchema.parse({
      dmPolicy: "allowlist",
      allowFrom: [12345, "!aabbccdd1122"],
    });

    expect(parsed.allowFrom).toEqual([12345, "!aabbccdd1122"]);
  });

  it("rejects invalid transport", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        transport: "serial",
      }),
    );
    expect(issues.some((issue) => issue.path.includes("transport"))).toBe(true);
  });

  it("applies sendPacing defaults", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
      }),
    );

    expect(config.sendPacing).toEqual({
      enabled: true,
      mode: "ack",
      minDelayMs: 200,
      maxDelayMs: 5000,
      airtimeMargin: 1.25,
      ackTimeoutMs: 6000,
      defaultSf: 8,
      defaultBw: 62_500,
      defaultCr: 8,
    });
  });

  it("accepts sendPacing overrides", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        sendPacing: {
          enabled: false,
          minDelayMs: 500,
          maxDelayMs: 3000,
          airtimeMargin: 2.0,
          defaultSf: 10,
          defaultBw: 125_000,
          defaultCr: 5,
        },
      }),
    );

    expect(config.sendPacing).toEqual({
      enabled: false,
      mode: "ack",
      minDelayMs: 500,
      maxDelayMs: 3000,
      airtimeMargin: 2.0,
      ackTimeoutMs: 6000,
      defaultSf: 10,
      defaultBw: 125_000,
      defaultCr: 5,
    });
  });

  it("rejects sendPacing with sub-1.0 airtime margin", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        sendPacing: {
          airtimeMargin: 0.5,
        },
      }),
    );

    expect(issues.some((issue) => issue.path.join(".") === "sendPacing.airtimeMargin")).toBe(true);
  });

  it("rejects sendPacing with out-of-range spreading factor", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        sendPacing: {
          defaultSf: 13,
        },
      }),
    );

    expect(issues.some((issue) => issue.path.join(".").startsWith("sendPacing.defaultSf"))).toBe(true);
  });

  it("rejects sendPacing with coding rate outside 1-8", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        sendPacing: {
          defaultCr: 9,
        },
      }),
    );

    expect(issues.some((issue) => issue.path.join(".").startsWith("sendPacing.defaultCr"))).toBe(true);
  });

  it("applies sendRetry defaults (disabled, conservative bounds)", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
      }),
    );

    expect(config.sendRetry).toEqual({
      enabled: false,
      maxAttempts: 2,
      backoffMs: 30_000,
    });
  });

  it("accepts sendRetry overrides", () => {
    const config = expectValidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        sendRetry: {
          enabled: true,
          maxAttempts: 3,
          backoffMs: 60_000,
        },
      }),
    );

    expect(config.sendRetry).toEqual({
      enabled: true,
      maxAttempts: 3,
      backoffMs: 60_000,
    });
  });

  it("rejects sendRetry above the attempt cap", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        sendRetry: {
          enabled: true,
          maxAttempts: 6,
        },
      }),
    );

    expect(issues.some((issue) => issue.path.join(".") === "sendRetry.maxAttempts")).toBe(true);
  });

  it("rejects sendRetry with a sub-second backoff", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        sendRetry: {
          enabled: true,
          backoffMs: 500,
        },
      }),
    );

    expect(issues.some((issue) => issue.path.join(".") === "sendRetry.backoffMs")).toBe(true);
  });

  it("rejects textChunkLimit below the schema minimum", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        textChunkLimit: 39,
      }),
    );
    expect(issues.some((issue) => issue.path.join(".") === "textChunkLimit")).toBe(true);
  });

  it("rejects textChunkLimit above the schema maximum", () => {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse({
        host: "192.168.1.10",
        textChunkLimit: 501,
      }),
    );
    expect(issues.some((issue) => issue.path.join(".") === "textChunkLimit")).toBe(true);
  });

  it("accepts an explicit native ping full-key allowlist at root and account scope", () => {
    const nodeId = "!" + "ab".repeat(32);
    const root = MeshcoreConfigSchema.safeParse({
      host: "192.168.1.10",
      commandPingAllowFrom: [nodeId],
    });
    expect(root.success).toBe(true);
    expect(root.success && root.data.commandPingAllowFrom).toEqual([nodeId]);

    const account = MeshcoreConfigSchema.safeParse({
      host: "192.168.1.10",
      accounts: { ops: { host: "192.168.1.11", commandPingAllowFrom: [nodeId] } },
    });
    expect(account.success).toBe(true);
    expect(account.success && account.data.accounts?.ops?.commandPingAllowFrom).toEqual([nodeId]);
  });

  // Drift-guard: the committed openclaw.plugin.json must be exactly what
  // `npm run sync-manifest` would write. This catches any hand-edits or
  // stale generated schema copies.
  it("committed manifest matches sync-manifest output", () => {
    const committed = JSON.parse(fs.readFileSync("./openclaw.plugin.json", "utf8"));
    const packageJson = JSON.parse(fs.readFileSync("./package.json", "utf8"));
    const canonicalSchema = JSON.parse(
      fs.readFileSync("./src/meshcore-channel-config.schema.json", "utf8"),
    );
    const generated = buildManifest(committed, packageJson, canonicalSchema, meshcoreChannelConfigUiHints);
    expect(generated).toEqual(committed);
  });

  // The host validates the config against the JSON schema in the manifest, not
  // against the zod schema. A setting that exists only in zod makes the host
  // refuse the whole config, so the gateway does not start.
  it("manifest schema knows every setting of the zod schema, and no others", () => {
    type Node = { properties?: Record<string, Node>; additionalProperties?: unknown };
    const paths = (node: Node, prefix = ""): string[] =>
      Object.entries(node.properties ?? {}).flatMap(([key, child]) => [
        `${prefix}${key}`,
        ...paths(child, `${prefix}${key}.`),
        ...(child.additionalProperties && typeof child.additionalProperties === "object"
          ? paths(child.additionalProperties as Node, `${prefix}${key}.*.`)
          : []),
      ]);
    const manifest = JSON.parse(fs.readFileSync("./openclaw.plugin.json", "utf8"));
    const fromManifest = paths(manifest.channelConfigs.meshcore.schema as Node);
    const fromZod = paths(MeshcoreChannelConfigSchema.schema as Node);
    expect(fromZod).toContain("accounts.*.groupLog.reactions");
    expect(fromManifest.sort()).toEqual(fromZod.sort());
  });

  it("the host validator accepts groupLog.reactions and reportFooter at both levels", async () => {
    const manifest = JSON.parse(fs.readFileSync("./openclaw.plugin.json", "utf8"));
    const settings = { groupLog: { reactions: true }, reportFooter: false };
    const config = { host: "192.0.2.10", ...settings, accounts: { ops: { host: "192.0.2.11", ...settings } } };
    const result = await materializeWithHostValidator(manifest.channelConfigs.meshcore.schema, config);
    expect(result).toMatchObject(config);
  });

  // Regression: importing the drift-guard builder must not rewrite the
  // committed manifest. We perturb an in-memory copy and assert the guard
  // reports the divergence.
  it("drift guard detects stale in-memory manifest without rewriting disk", () => {
    const committed = JSON.parse(fs.readFileSync("./openclaw.plugin.json", "utf8"));
    const packageJson = JSON.parse(fs.readFileSync("./package.json", "utf8"));
    const canonicalSchema = JSON.parse(
      fs.readFileSync("./src/meshcore-channel-config.schema.json", "utf8"),
    );
    const perturbed = buildManifest(
      committed,
      packageJson,
      canonicalSchema,
      meshcoreChannelConfigUiHints,
    );

    // Mutation B1: change a default in both root and account copies.
    const meshcoreSchema = (perturbed.channelConfigs as Record<string, Record<string, unknown>>)
      .meshcore.schema as Record<string, unknown>;
    const rootPacing = meshcoreSchema.properties.sendPacing as Record<string, unknown>;
    const accountPacing = ((meshcoreSchema.properties.accounts as Record<string, unknown>)
      .additionalProperties as Record<string, unknown>).properties.sendPacing as Record<string, unknown>;

    (rootPacing.properties as Record<string, { default: unknown }>).minDelayMs.default = 999;
    (accountPacing.properties as Record<string, { default: unknown }>).minDelayMs.default = 999;

    const issues = checkManifestDrift(perturbed);
    expect(issues).toContainEqual(expect.stringContaining("minDelayMs"));
    expect(issues).toContainEqual(expect.stringContaining("default for minDelayMs mismatch"));
  });

  // Drift-guard: every key of the zod channel config schema also exists in the
  // canonical JSON schema and in the manifest JSON schema. Checks BOTH copies
  // in openclaw.plugin.json (root channel config and per-account config).
  it("canonical and manifest schemas match zod keys", () => {
    const manifest = JSON.parse(fs.readFileSync("./openclaw.plugin.json", "utf8"));

    const issues = checkManifestDrift(manifest);
    expect(issues).toEqual([]);
  });
});


describe("group-wide tool policy hardening", () => {
  function compileManifestSchema() {
    const manifest = JSON.parse(fs.readFileSync("./openclaw.plugin.json", "utf8"));
    return new Ajv({ strict: false }).compile(manifest.channelConfigs.meshcore.schema);
  }

  function expectToolsBySenderRejected(config: Record<string, unknown>) {
    const issues = expectInvalidConfig(
      MeshcoreConfigSchema.safeParse(config) as ReturnType<typeof MeshcoreConfigSchema.safeParse>,
    );
    expect(
      issues.some((issue) => "keys" in issue && issue.keys.includes("toolsBySender")),
    ).toBe(true);

    const validate = compileManifestSchema();
    expect(validate(config)).toBe(false);
    expect(validate.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          keyword: "additionalProperties",
          params: { additionalProperty: "toolsBySender" },
        }),
      ]),
    );
  }

  it("rejects toolsBySender on an exact root group in runtime and manifest validation", () => {
    const base = MeshcoreConfigSchema.parse({ host: "192.0.2.10" });
    expectToolsBySenderRejected({
      ...base,
      groups: {
        "channel:0": { toolsBySender: { "!aabbccdd": { deny: ["exec"] } } },
      },
    });
  });

  it("rejects toolsBySender on a wildcard root group in runtime and manifest validation", () => {
    const base = MeshcoreConfigSchema.parse({ host: "192.0.2.10" });
    expectToolsBySenderRejected({
      ...base,
      groups: {
        "*": { toolsBySender: { "!aabbccdd": { deny: ["exec"] } } },
      },
    });
  });

  it("rejects toolsBySender in a named account in runtime and manifest validation", () => {
    const base = MeshcoreConfigSchema.parse({ host: "192.0.2.10" });
    const account = MeshcoreAccountSchema.parse({ host: "192.0.2.11" });
    expectToolsBySenderRejected({
      ...base,
      accounts: {
        ops: {
          ...account,
          groups: {
            "channel:0": { toolsBySender: { "!aabbccdd": { deny: ["exec"] } } },
          },
        },
      },
    });
  });

  it("removes toolsBySender from every canonical group schema copy", () => {
    const canonical = JSON.parse(
      fs.readFileSync("./src/meshcore-channel-config.schema.json", "utf8"),
    );
    expect(canonical.properties.groups.additionalProperties.properties.toolsBySender).toBeUndefined();
    expect(
      canonical.properties.accounts.additionalProperties.properties.groups.additionalProperties
        .properties.toolsBySender,
    ).toBeUndefined();
    expect(
      canonical.$defs.account.properties.groups.additionalProperties.properties.toolsBySender,
    ).toBeUndefined();
  });

  function resolveGroupTools(config: CoreConfig, accountId: string, groupId?: string) {
    const resolver = meshcorePlugin.groups?.resolveToolPolicy;
    expect(resolver).toBeTypeOf("function");
    return resolver!({ cfg: config, accountId, groupId } as never);
  }

  it("preserves an exact group's allow, alsoAllow, and deny policy as authored", () => {
    const exact = { allow: ["read"], alsoAllow: ["write"], deny: ["exec"] };
    const config = {
      channels: {
        meshcore: {
          host: "192.0.2.10",
          groups: {
            "*": { tools: { deny: ["wildcard"] } },
            "channel:0": { tools: exact },
          },
        },
      },
    } as CoreConfig;

    expect(resolveGroupTools(config, "default", "channel:0")).toEqual(exact);
  });

  it("falls back to wildcard tools when an exact group has no tools", () => {
    const wildcard = { allow: ["read"], alsoAllow: ["write"], deny: ["exec"] };
    const config = {
      channels: {
        meshcore: {
          host: "192.0.2.10",
          groups: {
            "*": { tools: wildcard },
            "channel:0": { requireMention: true },
          },
        },
      },
    } as CoreConfig;

    expect(resolveGroupTools(config, "default", "channel:0")).toEqual(wildcard);
    expect(resolveGroupTools(config, "default")).toBeUndefined();
  });

  it("returns the inherited root policy directly for one named account's empty group map", () => {
    const config = {
      channels: {
        meshcore: {
          host: "192.0.2.10",
          groups: { "channel:0": { tools: { deny: ["root-policy"] } } },
          accounts: {
            ops: { host: "192.0.2.11", groups: {} },
          },
        },
      },
    } as CoreConfig;

    // Same-account inheritance: returned directly (the host fallback would
    // resolve the same accountId). Deferral added nothing.
    expect(resolveGroupTools(config, "ops", "channel:0")).toEqual({ deny: ["root-policy"] });
  });

  it("applies the inherited root policy even when the configured key's case differs from the target", () => {
    const config = {
      channels: {
        meshcore: {
          host: "192.0.2.10",
          groups: { "Channel:0": { tools: { deny: ["root-policy"] } } },
          accounts: {
            ops: { host: "192.0.2.11", groups: {} },
          },
        },
      },
    } as CoreConfig;

    // The plugin matches group keys case-insensitively; the host fallback is
    // case-sensitive and would find nothing. Returning the inherited policy
    // directly closes that policy-drop gap (PR #76 review follow-up N1).
    expect(resolveGroupTools(config, "ops", "channel:0")).toEqual({ deny: ["root-policy"] });
  });

  it("returns a neutral policy when multiple accounts disable empty-group inheritance", () => {
    const config = {
      channels: {
        meshcore: {
          host: "192.0.2.10",
          groups: { "channel:0": { tools: { deny: ["root-policy"] } } },
          accounts: {
            ops: { host: "192.0.2.11", groups: {} },
            other: {
              host: "192.0.2.12",
              groups: { "channel:0": { tools: { deny: ["other-account"] } } },
            },
          },
        },
      },
    } as CoreConfig;

    expect(resolveGroupTools(config, "ops", "channel:0")).toEqual({ deny: [] });
  });
});
