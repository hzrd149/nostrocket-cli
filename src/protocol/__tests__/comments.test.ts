import { expect } from "@std/expect";
import { getCommentReplyPointer, getCommentRootPointer } from "applesauce-common/helpers/comment";
import { buildWorkflowEvent, indexActions, parseAction, type ProblemAction } from "../mod.ts";
import { sameCommentParent } from "../comments.ts";
import { action, build, expectCode, MAINTAINER, OUTSIDER, OWNER, problem, revision, ROOT, sign } from "./helpers.ts";

const coordinate = problem(OWNER, "3");
const leaf = revision(coordinate, { maintainers: [MAINTAINER] });
const edited = revision(coordinate, { by: MAINTAINER, previous: leaf, at: 20 });
const state = build([revision(ROOT, { status: "children" }), leaf, edited]);
const comment = (parent?: ProblemAction) =>
  sign(
    buildWorkflowEvent(
      state,
      coordinate,
      OUTSIDER,
      { type: "comment", text: "Looks good.", reply: parent?.id },
      30,
      undefined,
      parent,
    ),
    OUTSIDER,
  );

Deno.test("comments keep the owner's root and the maintainer's revision through nested replies", () => {
  const direct = comment();
  expect(getCommentRootPointer(direct)).toMatchObject({ type: "address", pubkey: OWNER, kind: 31971 });
  expect(direct.tags).toContainEqual(["e", edited.id, "", MAINTAINER]);
  const reply = comment(parseAction(direct));
  expect(getCommentRootPointer(reply)).toMatchObject({ type: "address", pubkey: OWNER, kind: 31971 });
  expect(getCommentReplyPointer(reply)).toMatchObject({ type: "event", id: direct.id, kind: 1111 });
  expect(sameCommentParent(direct, reply)).toBe(false);
});

Deno.test("replies resolve to a held action independently of order, and cannot choose another problem", () => {
  for (const marker of ["claim", "patched"] as const) {
    const target = action(coordinate, edited, OWNER, 21, marker);
    const parent = parseAction(target)!;
    const reply = comment(parent);
    expect(getCommentRootPointer(reply)).toMatchObject({
      type: "event",
      kind: target.kind,
      id: target.id,
      pubkey: OWNER,
    });
    expect(getCommentReplyPointer(reply)).toMatchObject({
      type: "event",
      kind: target.kind,
      id: target.id,
      pubkey: OWNER,
    });
    expect(indexActions([reply]).size).toBe(0);
    const nested = comment(indexActions([reply, target]).get(coordinate)![1]!);
    expect(getCommentRootPointer(nested)).toMatchObject({ id: target.id, kind: target.kind });
    expect(getCommentReplyPointer(nested)).toMatchObject({ id: reply.id, kind: 1111 });
    expect(indexActions([nested, reply, target, reply]).get(coordinate)?.map(({ id }) => id).sort()).toEqual(
      [reply.id, nested.id, target.id].sort(),
    );
    expect(sameCommentParent(reply, comment(parent))).toBe(true);
    expect(sameCommentParent(reply, nested)).toBe(false);
    const spoof = { ...reply, tags: [...reply.tags, ["A", ROOT]] };
    expect(indexActions([spoof, target]).get(ROOT)).toBeUndefined();
    expectCode("NOT_FOUND", () => comment({ ...parent, coordinate: ROOT }));
  }
});
