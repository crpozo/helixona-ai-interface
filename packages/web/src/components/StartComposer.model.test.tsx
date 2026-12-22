import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { CatalogModel } from "../lib/types";
import { StartComposer } from "./StartComposer";

vi.mock("../lib/api", () => ({ ApiError: class ApiError extends Error {} }));

const model = (alias: string, modelId: string, label: string, available = true): CatalogModel => ({ alias, modelId, label, description: "", costFactor: 1, available });
const models = [model("opus", "anthropic.claude-opus-5-6", "Opus 5.6"), model("gpt-sol", "openai.gpt-6.2-sol", "GPT-6.2 Sol"), model("gpt-luna", "openai.gpt-6-luna", "GPT-6 Luna")];
const composer = (place: string, list = models, userId = "u1") => <StartComposer models={list} defaultAlias="opus" remember={{ userId, place }} onStart={async () => undefined} />;
const choose = (from: string, vendor: string, to: RegExp) => {
  fireEvent.click(screen.getByRole("button", { name: `Model: ${from}` }));
  fireEvent.click(screen.getByRole("tab", { name: vendor }));
  fireEvent.click(screen.getByRole("option", { name: to }));
};

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe("The model chosen on a start screen is remembered", () => {
  it("a project opens on the model last chosen there; other places follow the latest choice until they have their own", () => {
    render(composer("project-a"));
    expect(screen.getByRole("button", { name: "Model: Opus 5.6" })).toBeTruthy();
    choose("Opus 5.6", "OpenAI", /GPT-6\.2 Sol/);
    cleanup();

    // Opening the project again: still OpenAI, not back to the default.
    render(composer("project-a"));
    expect(screen.getByRole("button", { name: "Model: GPT-6.2 Sol" })).toBeTruthy();
    cleanup();

    // A place with no choice of its own starts on the latest one; choosing there does not change project A.
    render(composer("home"));
    choose("GPT-6.2 Sol", "OpenAI", /GPT-6 Luna/);
    cleanup();
    render(composer("project-a"));
    expect(screen.getByRole("button", { name: "Model: GPT-6.2 Sol" })).toBeTruthy();
  });

  it("is per person, and a model the person may no longer use falls back to the default", () => {
    render(composer("project-a"));
    choose("Opus 5.6", "OpenAI", /GPT-6\.2 Sol/);
    cleanup();
    render(composer("project-a", models, "u2"));
    expect(screen.getByRole("button", { name: "Model: Opus 5.6" })).toBeTruthy();
    cleanup();
    render(composer("project-a", [models[0]!, model("gpt-sol", "openai.gpt-6.2-sol", "GPT-6.2 Sol", false)]));
    expect(screen.getByRole("button", { name: "Model: Opus 5.6" })).toBeTruthy();
  });
});
