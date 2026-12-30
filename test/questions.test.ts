import { expect, test } from "bun:test";
import { isQuestion } from "../src/web/questions.ts";

test("a question is one with a question mark at the end of a line, or that begins like one", () => {
  for (const text of ["What is 1+1?", "whats left", "why did the build fail", "Two things.\nWhich branch is it on?\nThanks", "it is done, right?", 'did it say "done?"', "Can you explain why it failed?", "could you remind me what we chose"]) {
    expect([text, isQuestion(text)]).toEqual([text, true]);
  }
});

test("a request for work is not one, nor is a command or a long brief", () => {
  for (const text of ["", "  ", "use the other branch", "Can you fix it?", "could we ship this today?", "please check the logs?", "/compact", "/btw why?", "however you like it", "Why? ".repeat(200)]) {
    expect([text, isQuestion(text)]).toEqual([text, false]);
  }
});
