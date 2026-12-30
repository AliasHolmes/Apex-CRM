import test from "node:test";
import assert from "node:assert/strict";
import { classifyTitleToSeniority } from "../server/leadSearch/accountGraph/accountKey.js";

test("classifyTitleToSeniority handles executive, partner, director, and IC titles", () => {
  assert.equal(classifyTitleToSeniority("Co-Founder & CEO"), "founder");
  assert.equal(classifyTitleToSeniority("Managing Director"), "director");
  assert.equal(classifyTitleToSeniority("Managing Partner"), "owner_partner");
  assert.equal(classifyTitleToSeniority("CTO"), "c_suite");
  assert.equal(classifyTitleToSeniority("VP Sales"), "vp");
  assert.equal(classifyTitleToSeniority("Head of Growth"), "head");
  assert.equal(classifyTitleToSeniority("Sales Development Representative SDR"), "ic");
  assert.equal(classifyTitleToSeniority("Marketing Manager"), "manager");
  assert.equal(classifyTitleToSeniority("Advisor"), "unknown");
});
