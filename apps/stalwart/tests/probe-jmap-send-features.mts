/** Probe JMAP vacation responder and send-hold features on fresh, outbound-isolated containers. */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { Probe, asArray, asRecord, asString, waitUntil, withTarget, type JsonRecord } from "./probe-subject-search.mts";

const VACATION = "urn:ietf:params:jmap:vacationresponse";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const SEND_USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", SUBMISSION];
const SENDER = "noreply@solace.test";
const EXTERNAL = "probe@example.com";
const SUBJECT = "solace send hold probe ";
const UPDATE: JsonRecord = {
  isEnabled: true,
  fromDate: "2026-12-23T23:00:00Z",
  toDate: "2027-01-04T23:00:00Z",
  subject: "Away until January",
  textBody: "I'm away and will reply when I'm back.",
  htmlBody: null,
};

type SendContext = { account: string; drafts: string; identity: string };

class SendFeaturesProbe extends Probe {
  async vacation(method: string, args: JsonRecord, session: JsonRecord): Promise<JsonRecord> {
    const primary = asRecord(session.primaryAccounts, "primaryAccounts");
    const account = asString(primary[VACATION] ?? primary["urn:ietf:params:jmap:mail"], "account");
    return this.callUsing(["urn:ietf:params:jmap:core", VACATION], method, { accountId: account, ...args });
  }

  async callUsing(using: readonly string[], method: string, args: JsonRecord): Promise<JsonRecord> {
    const body = JSON.stringify({ using, methodCalls: [[method, args, "probe"]] });
    const res = await this.request("/jmap/", body);
    const first = asArray(asArray(res.methodResponses, "methodResponses")[0], "methodResponses[0]");
    if (first[0] !== method) {
      throw new Error("Synthetic JMAP method refused");
    }
    return asRecord(first[1], "methodResponse");
  }

  async sendCalls(calls: unknown[]): Promise<JsonRecord[]> {
    const body = JSON.stringify({ using: SEND_USING, methodCalls: calls });
    const res = await this.request("/jmap/", body);
    return asArray(res.methodResponses, "methodResponses").map((entry) =>
      asRecord(asArray(entry, "methodResponse")[1], "methodResponse[1]"),
    );
  }

  async submit(
    context: SendContext,
    recipient: string,
    parameters: Record<string, string>,
    label: string,
    destroy = false,
  ): Promise<[string, JsonRecord]> {
    const email: JsonRecord = {
      mailboxIds: { [context.drafts]: true },
      keywords: { $draft: true },
      from: [{ email: SENDER }],
      to: [{ email: recipient }],
      subject: SUBJECT + label,
      textBody: [{ partId: "t", type: "text/plain" }],
      bodyValues: { t: { value: "Probe." } },
    };
    const submission: JsonRecord = {
      accountId: context.account,
      create: {
        s: {
          identityId: context.identity,
          emailId: "#d",
          envelope: {
            mailFrom: { email: SENDER, parameters },
            rcptTo: [{ email: recipient }],
          },
        },
      },
    };
    if (destroy) submission.onSuccessDestroyEmail = ["#s"];
    const [created, submitted, ...implicit] = await this.sendCalls([
      ["Email/set", { accountId: context.account, create: { d: email } }, "0"],
      ["EmailSubmission/set", submission, "1"],
    ]);
    const emailId = asString(asRecord(asRecord(created.created, "created").d, "created.d").id, "created.d.id");
    const destroyed = implicit[0] && Array.isArray(implicit[0].destroyed) ? implicit[0].destroyed : [];
    return [emailId, { ...submitted, destroyed }];
  }

  async cancel(account: string, submissionId: string): Promise<JsonRecord> {
    const [res] = await this.sendCalls([
      ["EmailSubmission/set", { accountId: account, update: { [submissionId]: { undoStatus: "canceled" } } }, "0"],
    ]);
    return res;
  }

  async pendingIds(account: string): Promise<string[]> {
    const [res] = await this.sendCalls([
      ["EmailSubmission/query", { accountId: account, filter: { undoStatus: "pending" } }, "0"],
    ]);
    return asArray(res.ids, "ids").map((id) => asString(id, "id"));
  }

  async inboxSubjects(account: string, inbox: string): Promise<Set<string>> {
    const [, listed] = await this.sendCalls([
      ["Email/query", { accountId: account, filter: { inMailbox: inbox, subject: SUBJECT.trim() } }, "q"],
      [
        "Email/get",
        {
          accountId: account,
          "#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
          properties: ["subject"],
        },
        "g",
      ],
    ]);
    return new Set(asArray(listed.list, "list").map((item) => asString(asRecord(item, "email").subject, "subject")));
  }

  async holds(session: JsonRecord): Promise<JsonRecord> {
    const account = asString(asRecord(session.primaryAccounts, "primaryAccounts")["urn:ietf:params:jmap:mail"], "account");
    const accountInfo = asRecord(asRecord(session.accounts, "accounts")[account], "accountInfo");
    const capabilities = asRecord(accountInfo.accountCapabilities, "accountCapabilities");
    const capability = capabilities[SUBMISSION] ? asRecord(capabilities[SUBMISSION], "submissionCap") : {};
    const maxDelayedSend = typeof capability.maxDelayedSend === "number" ? capability.maxDelayedSend : 0;
    const extensions = capability.submissionExtensions ? asRecord(capability.submissionExtensions, "submissionExtensions") : {};
    const report: JsonRecord = {
      maxDelayedSend,
      futureRelease: "FUTURERELEASE" in extensions,
    };
    const mailboxes = asArray((await this.call("Mailbox/get", { accountId: account })).list, "mailboxes");
    const roles: Record<string, string> = {};
    for (const rawBox of mailboxes) {
      const box = asRecord(rawBox, "mailbox");
      if (typeof box.role === "string") roles[box.role] = asString(box.id, "box.id");
    }
    const [identities] = await this.sendCalls([["Identity/get", { accountId: account }, "0"]]);
    const identity = asString(asRecord(asArray(identities.list, "identities")[0], "identity").id, "identity.id");
    const context: SendContext = { account, drafts: roles.drafts, identity };
    try {
      const started = Date.now() / 1000;
      const [, held] = await this.submit(context, SENDER, { HOLDFOR: "600" }, "held");
      const heldCreated = held.created ? asRecord(held.created, "held.created") : {};
      const created = heldCreated.s ? asRecord(heldCreated.s, "held.created.s") : {};
      const createdId = typeof created.id === "string" ? created.id : "";
      const sendAt = Date.parse(typeof created.sendAt === "string" ? created.sendAt : "1970-01-01T00:00:00Z") / 1000;
      report.holdForPending = created.undoStatus === "pending" && Math.abs(sendAt - started - 600) < 30;
      report.pendingQueried = (await this.pendingIds(account)).includes(createdId);
      const cancelHeld = await this.cancel(account, createdId);
      report.cancelUpdated = Boolean(cancelHeld.updated && createdId in asRecord(cancelHeld.updated, "updated"));

      const [, short] = await this.submit(context, SENDER, { HOLDFOR: "5" }, "canceled");
      const shortCreated = short.created ? asRecord(short.created, "short.created") : {};
      const canceledId = shortCreated.s ? asString(asRecord(shortCreated.s, "short.created.s").id, "short.id") : "";
      const shortCancelRes = await this.cancel(account, canceledId);
      const shortCanceled = Boolean(shortCancelRes.updated && canceledId in asRecord(shortCancelRes.updated, "updated"));
      await this.submit(context, SENDER, { HOLDFOR: "8" }, "control");

      const deliveredSubjects = await waitUntil(async () => {
        const subjects = await this.inboxSubjects(account, roles.inbox);
        if (!subjects.has(`${SUBJECT}control`)) {
          throw new Error("Control message not delivered yet");
        }
        return subjects;
      });
      report.canceledNeverDelivered = shortCanceled && !deliveredSubjects.has(`${SUBJECT}canceled`);
      const lateCancel = await this.cancel(account, canceledId);
      const notUpdated = lateCancel.notUpdated ? asRecord(lateCancel.notUpdated, "notUpdated") : {};
      const notUpdatedEntry = notUpdated[canceledId] ? asRecord(notUpdated[canceledId], "notUpdated[id]") : {};
      report.cannotUnsendAfterSend = notUpdatedEntry.type === "cannotUnsend";

      const beyond = new Date(Date.now() + 8 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
      const [, late] = await this.submit(context, SENDER, { HOLDUNTIL: beyond }, "beyond");
      report.holdUntilBeyondLimitRefused = Boolean(late.notCreated && "s" in asRecord(late.notCreated, "notCreated"));

      const within = new Date(Date.now() + 6 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
      const [, scheduled] = await this.submit(context, SENDER, { HOLDUNTIL: within }, "scheduled");
      const schedCreated = scheduled.created ? asRecord(scheduled.created, "scheduled.created") : {};
      const schedEntry = schedCreated.s ? asRecord(schedCreated.s, "scheduled.created.s") : {};
      const scheduledId = typeof schedEntry.id === "string" ? schedEntry.id : "";
      report.holdUntilWithinLimitPending = schedEntry.undoStatus === "pending";
      await this.cancel(account, scheduledId);

      const [emailId, external] = await this.submit(context, EXTERNAL, { HOLDFOR: "600" }, "external", true);
      const extCreated = external.created ? asRecord(external.created, "external.created") : {};
      const externalId = extCreated.s ? asString(asRecord(extCreated.s, "external.created.s").id, "external.id") : "";
      const extDestroyed = Array.isArray(external.destroyed) ? external.destroyed : [];
      report.externalDestroyedWhilePending = extDestroyed.includes(emailId) && (await this.pendingIds(account)).includes(externalId);
      const extCancel = await this.cancel(account, externalId);
      report.externalCancelUpdated = Boolean(extCancel.updated && externalId in asRecord(extCancel.updated, "updated"));
    } finally {
      for (const submissionId of await this.pendingIds(account)) {
        await this.cancel(account, submissionId);
      }
      const found = asArray((await this.call("Email/query", { accountId: account, filter: { subject: SUBJECT.trim() } })).ids, "ids");
      if (found.length > 0) {
        await this.call("Email/set", { accountId: account, destroy: found });
      }
    }
    const checkValues = Object.entries(report)
      .filter(([key]) => key !== "maxDelayedSend")
      .map(([, value]) => value);
    report.passed = maxDelayedSend > 0 && checkValues.every((value) => value === true);
    return report;
  }

  async runFeatures(): Promise<JsonRecord> {
    const session = await waitUntil(() => this.request("/jmap/session"));
    const capabilities = session.capabilities ? asRecord(session.capabilities, "capabilities") : {};
    const advertised = VACATION in capabilities;
    const report: JsonRecord = { vacationAdvertised: advertised, vacationRoundTrip: false };
    if (advertised) {
      const updated = await this.vacation("VacationResponse/set", { update: { singleton: UPDATE } }, session);
      const listed = asArray((await this.vacation("VacationResponse/get", { ids: ["singleton"] }, session)).list, "list");
      const stored = listed[0] ? asRecord(listed[0], "stored") : {};
      const updatedMap = updated.updated ? asRecord(updated.updated, "updated") : {};
      report.vacationRoundTrip =
        "singleton" in updatedMap && Object.entries(UPDATE).every(([key, value]) => stored[key] === value);
      await this.vacation("VacationResponse/set", { update: { singleton: { isEnabled: false } } }, session);
    }
    const holds = await this.holds(session);
    report.holds = holds;
    report.passed = report.vacationAdvertised === true && report.vacationRoundTrip === true && holds.passed === true;
    return report;
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      assert: { type: "boolean", default: false },
      image: { type: "string", default: "localhost/solace-test-stalwart" },
    },
  });
  const report = await withTarget(values.image, async ({ base }) => {
    const outcome = await new SendFeaturesProbe(base).runFeatures();
    console.log(JSON.stringify(outcome, null, 2));
    return outcome;
  });
  return values.assert && report.passed !== true ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
