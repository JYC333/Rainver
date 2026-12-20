import { expect, it } from "vitest";
import { recipients } from "../src/modules/agents/privateParticipants.js";

const roster = {
  chair: "bob", revision: "v1",
  members: ["Ada", "Ada Smith", "Bob"].map(name => ({
    name, id: name, sessionId: name.toLowerCase(), profileId: "profile",
  })),
};

it.each(["@types/node", "@Injectable()", "@@ diff", "@Absent hi", "ask @Ada"])(
  "keeps %s as ordinary input for the current chair", text => {
    expect(recipients("main", roster, text)).toEqual(["bob"]);
  });

it("uses the longest exact address, once per member, without electing a new chair", () => {
  expect(recipients("main", roster, "@Ada Smith @Ada @Ada @Assistant @types/node")).toEqual(["ada smith", "ada", "main"]);
  expect(recipients("main", roster, "next")).toEqual(["bob"]);
  expect(() => recipients("main", roster, "@Ada @Ada Smith @Assistant @Bob review")).toThrow(/three/);
});
