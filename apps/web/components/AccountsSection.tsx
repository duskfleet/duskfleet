import type { AccountRow, AccountsView } from "@/lib/accounts";
import { usedByText } from "@/lib/accounts";
import { CostCell } from "./CostCell";
import { Section } from "./Settings";

/** The empty state's snippet: the `accounts:` syntax of #481 (docs/configuration.md, Named accounts). */
const SNIPPET = `# duskfleet.yaml
accounts:
  work: { harness: claude, home: ~/.claude-work }`;

const BLURB =
  "Which login pays for an agent's runs. Defined under accounts: in duskfleet.yaml and chosen per agent with account: <name>. Credentials are never shown: only where they come from and whether that place exists on this host.";

function plural(n: number, one: string): string {
  return `${n} ${n === 1 ? one : `${one}s`}`;
}

function Credentials({ row }: { row: AccountRow }) {
  const c = row.credentials;
  return (
    <span className="acct-cred">
      <span className="acct-cred-kind">{c.kind === "variable" ? "variable name" : "directory"}</span>
      <code>{c.kind === "variable" ? c.names.join(", ") : c.kind === "directory" ? c.path : "the CLI's default"}</code>
    </span>
  );
}

function Location({ row }: { row: AccountRow }) {
  if (row.found === null)
    return (
      <span className="flag quiet" title="The CLI's default login: nothing to check here">
        default
      </span>
    );
  return row.found ? (
    <span className="flag ok">found</span>
  ) : (
    <span className="flag warn" title={row.missing ?? undefined}>
      not found
    </span>
  );
}

function UsedBy({ row }: { row: AccountRow }) {
  if (!row.agents.length) return <span className="muted">no agent uses it</span>;
  const { shown, more } = usedByText(row.agents);
  return (
    <span className="acct-used" title={row.agents.join(", ")}>
      <code>{shown}</code>
      {more > 0 && <span className="acct-more">+{more} more</span>}
    </span>
  );
}

/**
 * Settings › Accounts (DS-35, issue #499): `accounts:` of duskfleet.yaml, read-only. One row per
 * account at 640 px and up, one card per account below; the footer names the default login each
 * harness uses for the agents without `account:`. Never a credential value: only where it comes from.
 */
export function AccountsSection({ view }: { view: AccountsView }) {
  const { rows, defaults } = view;
  const summary = rows.length ? `read-only · ${plural(rows.length, "account")}` : "read-only · none configured";
  return (
    <Section
      id="accounts"
      title="Accounts"
      blurb={rows.length ? BLURB : "No accounts configured: every harness uses its default login on this host."}
      summary={summary}
      status={<span className="flag quiet">read-only</span>}
    >
      {rows.length ? (
        <>
          <div className="acct-scroll">
            <table className="acct-table">
              <thead>
                <tr>
                  <th scope="col">Account</th>
                  <th scope="col">Harness</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Credentials from</th>
                  <th scope="col">Location</th>
                  <th scope="col">Used by</th>
                  <th scope="col">This month</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="acct-row">
                    <td className="acct-id">
                      <code>{r.id}</code>
                      {/* the card's second line at 390 px: harness and kind */}
                      <span className="acct-sub">
                        {r.harness} · {r.kind}
                      </span>
                    </td>
                    <td className="acct-harness">{r.harness}</td>
                    <td className="acct-kind">{r.kind}</td>
                    <td className="acct-from">
                      <Credentials row={r} /> <Location row={r} />
                    </td>
                    <td className="acct-location">
                      <Location row={r} />
                    </td>
                    <td className="acct-agents">
                      <UsedBy row={r} />
                    </td>
                    <td className="acct-month">
                      <CostCell usd={r.monthUsd} status={r.monthStatus} billingType={r.local ? "local" : null} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {defaults.length > 0 && (
            <p className="acct-foot">
              Default logins:{" "}
              {defaults.map((d) => (
                <span key={d.harness} className="acct-default">
                  <code>
                    {d.harness} · {plural(d.agents, "agent")}
                  </code>
                </span>
              ))}{" "}
              <span className="muted">(agents without an account field use the CLI's own login on this host)</span>
            </p>
          )}
        </>
      ) : (
        <div className="acct-empty">
          <pre className="acct-snippet">
            <code>{SNIPPET}</code>
          </pre>
          <p>
            Then add <code>account: work</code> to an agent's frontmatter. Accounts appear here on the next page load
            (the config is re-read, no restart).
          </p>
        </div>
      )}
    </Section>
  );
}
