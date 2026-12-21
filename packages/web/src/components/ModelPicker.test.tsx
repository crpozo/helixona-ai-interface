import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { CatalogModel } from "../lib/types";
import { ModelPicker } from "./ModelPicker";

const model = (alias: string, modelId: string, label: string): CatalogModel => ({ alias, modelId, label, description: "For something", costFactor: 1, available: true });

afterEach(cleanup);

describe("ModelPicker", () => {
  it("stays the same size with many models and vendors: one tab per vendor, a list that scrolls", () => {
    const claude = Array.from({ length: 12 }, (_, i) => model(`c${i}`, `anthropic.claude-line-${i}`, `Claude line ${i}`));
    const models = [...claude, model("gpt-luna", "openai.gpt-6-luna", "GPT-6 Luna"), model("nova", "acme.nova-1", "Nova 1")];
    const onChange = vi.fn();
    render(<ModelPicker id="m" label="Model" models={models} value="c9" onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Model: Claude line 9" }));

    // A vendor the picker has never heard of gets its own tab, named from the model id.
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Claude", "OpenAI", "Acme"]);
    // Only the open vendor's models are listed, and the list is capped at six rows (it scrolls past that).
    const list = screen.getByRole("listbox", { name: "Model" });
    expect(screen.getAllByRole("option")).toHaveLength(12);
    expect(parseInt(list.style.maxHeight, 10)).toBeLessThanOrEqual(6 * 56);

    fireEvent.click(screen.getByRole("tab", { name: "Acme" }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Nova 1For something"]);
    fireEvent.click(screen.getByRole("option", { name: /Nova 1/ }));
    expect(onChange).toHaveBeenCalledWith("nova");
  });

  it("shows no tabs when every model is from one vendor", () => {
    render(<ModelPicker id="m" label="Model" models={[model("sonnet", "anthropic.claude-sonnet-5-6", "Sonnet 5.6"), model("opus", "anthropic.claude-opus-5-6", "Opus 5.6")]} value="opus" onChange={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Model: Opus 5.6" }));
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getAllByRole("option")).toHaveLength(2);
  });
});
