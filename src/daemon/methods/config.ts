import { type CliConfig, CONFIG_KEYS, describeConfig } from "../../config.ts";
import { CliError } from "../../rpc/errors.ts";
import type { Handlers } from "../main.ts";
import type { SessionControl } from "../session.ts";

function spec(key: string) {
  if (Object.hasOwn(CONFIG_KEYS, key)) return CONFIG_KEYS[key];
  throw new CliError("BAD_REQUEST", `Unknown config key: ${key}`, `Keys: ${Object.keys(CONFIG_KEYS).join(", ")}`);
}

export function configHandlers(session: SessionControl): Handlers {
  return {
    "config.get": async () => describeConfig(await session.config()),
    "config.set": async ({ key, values }) => {
      const { field, parse } = spec(key);
      let value: string[];
      try {
        value = parse(values);
      } catch (error) {
        throw new CliError("BAD_REQUEST", (error as Error).message);
      }
      return describeConfig(await session.updateConfig((config) => ({ ...config, [field]: value })));
    },
    "config.unset": async ({ key }) => {
      const { field } = spec(key);
      return describeConfig(
        await session.updateConfig((config) => {
          const next: CliConfig = { ...config };
          delete next[field];
          return next;
        }),
      );
    },
  };
}
