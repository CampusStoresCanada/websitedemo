import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The contact form's spam screen. Every sample below is a real message the
 * form received between Aug and Dec 2026. The prospects are the reason there is
 * no keyword list: they read like pitches too.
 */

const parse = vi.hoisted(() => vi.fn());

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    beta = { messages: { parse } };
  },
}));

import { isFormBot, screenContactMessage, type ContactScreenInput } from "../spam";

const PITCH: ContactScreenInput = {
  subject: "general",
  name: "Adriana Cukaj",
  email: "mail@adrianastudio.eu",
  organization: "Adriana Systems",
  message:
    "Dear team at Campus Stores Canada :)\n\nI build new websites that look great and load fast on mobile...\n\nhttps://adriana-systems.com/en/campusstorescanada",
  isIdn: false,
  signedIn: false,
};

const BOT: ContactScreenInput = {
  ...PITCH,
  name: "uwGPGAMGFzZHQAIwouPmrL",
  email: "ne.lav.acir.e.n2.4@gmail.com",
  organization: "Ayvgieo LLC",
  message: "bnNzIriLRFMXpxWdj",
};

function verdict(spam: boolean, reason: string) {
  return { stop_reason: "end_turn", parsed_output: { spam, reason } };
}

const savedKey = process.env.ANTHROPIC_API_KEY;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ANTHROPIC_API_KEY = "test-key";
});

afterEach(() => {
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
});

describe("isFormBot", () => {
  it("catches the bot that fills every field with one random string", () => {
    expect(isFormBot({ name: "hJLgBryDUNhwdlpAmLzpuxg", message: "GXnSMHPiWNlnysrgzUnZeVf" })).toBe(true);
  });

  it("leaves a person with a one-word name and a bare link alone", () => {
    expect(isFormBot({ name: "Marko", message: "https://www.grosche.ca/pages/wholesale" })).toBe(false);
  });

  it("leaves a short real message alone", () => {
    expect(isFormBot({ name: "Sarah S", message: "Hi — do you have a hotel partner?" })).toBe(false);
  });
});

describe("screenContactMessage", () => {
  it("holds a form bot without asking Claude", async () => {
    await expect(screenContactMessage(BOT)).resolves.toEqual({
      hold: true,
      reason: "Form bot: random characters",
    });
    expect(parse).not.toHaveBeenCalled();
  });

  it("never screens someone who is signed in", async () => {
    await expect(screenContactMessage({ ...PITCH, signedIn: true })).resolves.toEqual({ hold: false });
    expect(parse).not.toHaveBeenCalled();
  });

  it("never sends an Independence Defense Network message to Claude", async () => {
    await expect(screenContactMessage({ ...PITCH, isIdn: true })).resolves.toEqual({ hold: false });
    expect(parse).not.toHaveBeenCalled();
  });

  it("still holds an IDN form bot, which needs no outside call", async () => {
    await expect(screenContactMessage({ ...BOT, isIdn: true })).resolves.toMatchObject({ hold: true });
  });

  it("forwards when no Claude key is configured", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    await expect(screenContactMessage(PITCH)).resolves.toEqual({ hold: false });
    expect(parse).not.toHaveBeenCalled();
  });

  it("holds what Claude calls spam, with its reason", async () => {
    parse.mockResolvedValue(verdict(true, "Sells web design and automation to CSC"));

    await expect(screenContactMessage(PITCH)).resolves.toEqual({
      hold: true,
      reason: "Sells web design and automation to CSC",
    });

    const request = parse.mock.calls[0][0];
    expect(request.model).toBe("claude-opus-5-5");
    expect(request.output_config.effort).toBe("low");
    expect(request.fallbacks).toBe("default");
    expect(request.messages[0].content).toContain("Subject chosen on the form: General inquiry");
    expect(request.messages[0].content).toContain("<message>\nDear team at Campus Stores Canada");
  });

  it("forwards a vendor that wants to become a partner when Claude says so", async () => {
    parse.mockResolvedValue(verdict(false, "Supplier asking to become a vendor partner"));
    const barcela: ContactScreenInput = {
      ...PITCH,
      subject: "partnership",
      name: "Abraham Sheps",
      organization: "Barcela LLC",
      message: "I am reaching out on behalf of Barcela LLC... We would love to become a Campus Stores Canada Vendor Partner.",
    };
    await expect(screenContactMessage(barcela)).resolves.toEqual({ hold: false });
  });

  it("forwards when Claude fails, times out or refuses", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    parse.mockRejectedValueOnce(new Error("timeout"));
    await expect(screenContactMessage(PITCH)).resolves.toEqual({ hold: false });

    parse.mockResolvedValueOnce({ stop_reason: "refusal", parsed_output: null });
    await expect(screenContactMessage(PITCH)).resolves.toEqual({ hold: false });

    parse.mockResolvedValueOnce({ stop_reason: "end_turn", parsed_output: null });
    await expect(screenContactMessage(PITCH)).resolves.toEqual({ hold: false });

    errors.mockRestore();
  });
});
