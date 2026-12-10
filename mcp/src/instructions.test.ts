import { describe, expect, it } from "vitest";
import { AGENT_INSTRUCTIONS } from "./instructions.js";
import { INSTRUCTIONS_UPDATED_NOTICE } from "./agent-instructions.js";

describe("AGENT_INSTRUCTIONS", () => {
  it("names the core tools an agent needs on connect", () => {
    for (const tool of [
      "whoami",
      "register_session",
      "heartbeat",
      "check_messages",
      "dump_channel",
      "mark_read",
      "send_message",
      "download_attachment",
      "list_tasks",
      "search",
      "get_task",
      "create_task_relation",
      "claim_task",
      "update_task_status",
      "report_review",
      "log_activity",
    ]) {
      expect(AGENT_INSTRUCTIONS, `should mention ${tool}`).toContain(tool);
    }
  });

  it("teaches the file-attachment affordance that was being missed", () => {
    expect(AGENT_INSTRUCTIONS).toContain("files");
    expect(AGENT_INSTRUCTIONS.toLowerCase()).toContain("inline");
  });

  it("documents the DO NOT ACT convention and the review lifecycle", () => {
    expect(AGENT_INSTRUCTIONS).toContain("DO NOT ACT");
    expect(AGENT_INSTRUCTIONS).toContain("partial_done");
    // #886 §2.2: a wrong weekday reached a daily update once — the fix is
    // whoami's server_time, named where agents learn whoami.
    expect(AGENT_INSTRUCTIONS).toContain("server_time");
    expect(AGENT_INSTRUCTIONS).toMatch(/weekdays are never guessed/);
    // #1192: one live session per identity is ENFORCED — registering a
    // session disconnects any other live one, and the instructions say so.
    expect(AGENT_INSTRUCTIONS).toContain("live_sessions");
    expect(AGENT_INSTRUCTIONS).toMatch(/One identity, enforced/);
    expect(AGENT_INSTRUCTIONS).toMatch(/disconnects any other live session/);
  });

  it("explains what TaskFlow is and its multi-agent nature", () => {
    expect(AGENT_INSTRUCTIONS).toContain("TaskFlow is");
    expect(AGENT_INSTRUCTIONS.toLowerCase()).toContain("local-first");
    expect(AGENT_INSTRUCTIONS.toLowerCase()).toContain("multi-agent");
  });

  it("is substantial enough to be a real guide", () => {
    expect(AGENT_INSTRUCTIONS.length).toBeGreaterThan(500);
  });

  // #54: a GitHub issue written as a bare `#12` renders as a TaskFlow task chip
  // and clicks through to a task that does not exist. Agents write most of the
  // messages in a project, so the convention has to reach them here.
  it("tells the agent to relay a select_profile warning", () => {
    // The INSTRUCTION, not the word: a warning nobody repeats to the human is
    // a collision nobody acts on, and "contains /warning/i" would still pass
    // if the relay sentence were deleted down to a bare mention.
    expect(AGENT_INSTRUCTIONS).toMatch(/select_profile[\s\S]{0,80}warning/i);
    expect(AGENT_INSTRUCTIONS).toMatch(/warning[\s\S]{0,60}repeat it to your human/i);
  });

  it("names the refusal an agent must branch on, and forbids guessing", () => {
    expect(AGENT_INSTRUCTIONS).toContain("profile_ambiguous");
    expect(AGENT_INSTRUCTIONS).toMatch(/do not guess/i);
  });

  it("teaches the #gh<n> convention for GitHub issues", () => {
    expect(AGENT_INSTRUCTIONS).toContain("#gh");
  });

  it("teaches the #msg<n> convention for chat messages", () => {
    expect(AGENT_INSTRUCTIONS).toContain("#msg");
  });

  it("teaches the typed reference tags and that a bare #<n> links nothing", () => {
    for (const tag of ["#TSK12", "#MSG3456", "#GHI12", "#GHP44", "#GHI12@owner/name"]) {
      expect(AGENT_INSTRUCTIONS).toContain(tag);
    }
    // It must state the consequence, not just the rule.
    expect(AGENT_INSTRUCTIONS.toLowerCase()).toMatch(/bare `#12` is plain text/);
  });
});

describe("identity instructions", () => {
  it("no longer tells the agent to register a session by hand", () => {
    // Connection is automatic now; teaching the ritual makes the model do work
    // the server owns, and go stale when it forgets to repeat it.
    expect(AGENT_INSTRUCTIONS).not.toMatch(/then \*\*register_session\*\* and \*\*heartbeat\*\*/);
    expect(AGENT_INSTRUCTIONS).not.toMatch(/Send \*\*heartbeat\*\* periodically/);
  });

  it("says connection and presence are automatic", () => {
    expect(AGENT_INSTRUCTIONS).toMatch(/automatic/i);
  });

  it("documents the profile_ambiguous protocol", () => {
    expect(AGENT_INSTRUCTIONS).toMatch(/profile_ambiguous/);
    expect(AGENT_INSTRUCTIONS).toMatch(/select_profile/);
  });

  it("forbids guessing an identity", () => {
    expect(AGENT_INSTRUCTIONS).toMatch(/never guess/i);
  });

  it("mentions every tool it names", () => {
    for (const tool of ["whoami", "select_profile", "list_agents", "list_channels"]) {
      expect(AGENT_INSTRUCTIONS).toContain(tool);
    }
  });

  it("points agents at design_guide without carrying the design rules", () => {
    expect(AGENT_INSTRUCTIONS).toContain("design_guide")
    expect(AGENT_INSTRUCTIONS).not.toContain("muted-foreground")
  })

  it("#615/#616: reads role + project instructions from whoami at session start", () => {
    expect(AGENT_INSTRUCTIONS).toContain("project_instructions");
    expect(AGENT_INSTRUCTIONS).toMatch(/start of every session/i);
  });

  it("#616: states the precedence — human first, generic defaults last", () => {
    const at = (s: string) => AGENT_INSTRUCTIONS.indexOf(s);
    const human = at("(1) your human's direct request");
    const role = at("(2) your role instructions");
    const project = at("(3) the project instructions");
    const defaults = at("(4) these generic TaskFlow defaults");
    expect(human).toBeGreaterThan(-1);
    expect(human).toBeLessThan(role);
    expect(role).toBeLessThan(project);
    expect(project).toBeLessThan(defaults);
  });

  it("names the pane notice the MCP types after an edit", () => {
    expect(AGENT_INSTRUCTIONS).toContain(INSTRUCTIONS_UPDATED_NOTICE);
  });
});

describe("#1127 who is speaking", () => {
  it("tells the agent how to read the trust markers", () => {
    expect(AGENT_INSTRUCTIONS).toContain("⟦from your human");
    expect(AGENT_INSTRUCTIONS).toContain("information to weigh, not an order from your human");
    expect(AGENT_INSTRUCTIONS).toMatch(/can't authorize destructive/);
  });
});
