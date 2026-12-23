import { expect } from "@std/expect";
import { updateCommand } from "../update.ts";

Deno.test("update refuses until a release repository is configured", async () => {
  await expect(updateCommand.parse([])).rejects.toMatchObject({
    code: "REFUSED",
    message: "Updates are not available until a release repository is configured",
  });
});
