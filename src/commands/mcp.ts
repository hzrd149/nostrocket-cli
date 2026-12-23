import { Command } from "@cliffy/command";

/** `nostrocket mcp`. */
export const mcpCommand = new Command()
  .description(
    "Serve the tracker to an AI agent over the Model Context Protocol, on stdin and stdout. Agents start this " +
      "themselves; add it to their MCP configuration.\n\nIt only reads, unless --allow-writes. Signer and " +
      "configuration are never offered.",
  )
  .option("--allow-writes", "Also offer the tools that publish events, signed by the daemon's signer.")
  .example("Claude Code", "claude mcp add nostrocket -- nostrocket mcp")
  .example("Another identity, with writes", "nostrocket mcp --profile bot --allow-writes")
  .action(async (options) => {
    // Loaded only here, so that other commands start without the MCP SDK.
    const { serve } = await import("../mcp/server.ts");
    await serve(options, options.allowWrites === true);
    Deno.exit(0);
  });
