# Security

Report a vulnerability through [GitHub](https://github.com/neon-solutions/access-layer/security/advisories/new).

## Encryption

Secret values, downstream OAuth tokens and the arguments of calls that wait for approval are encrypted with AES-256-GCM before they reach the database. The key comes from `ACCESS_LAYER_SECRET`, and each ciphertext is bound to its row. Better Auth encrypts its signing keys with the same secret. Tokens of agents are stored as hashes. Whoever has both the database and `ACCESS_LAYER_SECRET` can read every secret, so keep them apart, or put the values into a store of your own with `secretStore`.

Names, notes and tags of secrets are not encrypted. Don't write a password into a note.

## How agents sign in

| Way             | For                        | Credential                                    |
| --------------- | -------------------------- | --------------------------------------------- |
| OAuth 2.1       | MCP clients with a browser | Access tokens that expire, and refresh tokens |
| Signed requests | The CLI                    | A key on the machine that signs every request |
| Token `alt_…`   | CI and programs            | A bearer token with an optional expiry        |

All three end at an agent, and its grants decide what it may do. access-layer reads the grants for every call, so a revoked grant ends access immediately.

A person can give an agent an end when they create or accept it. From that moment, access-layer refuses all three credentials, and calls of programs that are still running. The next maintenance revokes the agent with its keys, tokens, grants and open approvals, and the audit log gets an entry `agent.expire`. The end cannot be moved. An agent that is needed for longer connects again as a new one.

The protocols behind signed requests ([Agent Auth](https://agentauthprotocol.com)) and OAuth also allow registrations with a URL for keys or for logout messages. access-layer refuses them, because its server would send requests to an address that a stranger chose.

## Sign-ins to MCP servers

An MCP server names the service that people sign in to, and a hostile one can name a service that it does not belong to. access-layer checks that the named service confirms its settings, and that the answer to a sign-in comes from that service when the service says who it is.

Some services do not name themselves in that answer. A hostile server can then show the sign-in page of such a service, receive the code of that sign-in, and use it to reach your account there. Add only MCP servers that you trust, and do not confirm a sign-in when its page belongs to a service that has nothing to do with the server.

## What agents see

- MCP answers have names and notes of secrets, never values. An agent with `secrets.read` can read the value through the REST API and the CLI.
- access-layer replaces its secrets in the answers and errors of a downstream server when the server repeats them. This works for unchanged values of 6 or more characters, also when they are a number or inside of a JSON text, whatever characters the server escapes there. It cannot find a value that a server encodes differently, such as in Base64.
- `access-layer run` gives the value to the program. An agent that controls the program can print it in another encoding. Grant `secrets.read` only when an agent may know the value, and use an MCP server with a reference otherwise.

## Code mode

Programs run in QuickJS, compiled to WebAssembly, with limits on time, memory and output. A program and the tool answers that it holds get 64 MB of memory inside QuickJS. Taking more is an error, which ends the program unless it catches it. The server also needs memory for the thread and for texts on their way in and out, so plan about 180 MB for a program at its limit. A program may compute for ten seconds, and waiting for tools does not count. Each program has a thread of its own, which access-layer ends when the program does not stop. Programs have no network, files or imports, and they reach only the tools that the agent may call. Each call checks the grants again. A program that is not done after five minutes ends with an error. When the runtime itself fails, the agent gets an error without the cause, and the server log has it.

When a call needs an approval that nobody gives in time, the program is put aside. `resume` starts it again from the top, with the same tools, time and random numbers, and gives it the answers of its finished calls in the same order as before. So it takes the same path, and no call goes out twice. When the server stopped during a call, nobody knows if that call took effect. The program gets an error for it, and access-layer does not repeat it. Only the agent that started a program can resume it, for 24 hours.

## Agents that give access to others

An agent with the grant `agents.grant` decides about the access of other agents. A person allows this once, like any other grant. When that grant asks for approval, a person also confirms each time that the agent gives access, unless they approve every use for a while. These rules hold for every grant that the agent makes:

- It has the access itself, no part of it asks for approval or limits arguments, and its credential is not restricted to less.
- The grant gets the earliest end that its own access, its right to give access, and the agent itself have at that moment. Revoking or deleting one of them later does not end the grants that it gave. Find those in the audit log under this agent, and revoke them on the pages of the other agents.
- It cannot give `agents.grant` to another agent, or change its own access.
- The audit log has an entry with the agent as the one who acted, also when it tried to pass on what it may not.

A lasting grant replaces the one that the other agent has for the same capability. So it can remove an approval or a limit, or add an approval. A text that tricks this agent can give access to other agents, and the member who owns this agent can use it to give its access to their own other agents. Grant `agents.grant` only to an agent that you would trust with everything it can use.

## Approvals

A person reads the arguments of a call and answers it. An approval serves one call: this agent, this tool, these arguments, and this place in the program. It works for one hour, and only once, also when equal calls come at the same time. The order of the arguments does not matter. The pages for approvals and the page of an agent show some characters as escapes such as `\u0435`, because an agent can use them to make a name look like another one, or to move the end of a value out of sight. These are all characters outside ASCII in limits and in the names of arguments. In the values of arguments, they are the invisible ones and, except for the usual space, the ones that Chrome draws as blank.

A request is open for one hour, and equal calls share it. A refusal also holds for one hour. Until then, the same call gets the refusal with the reason that the person wrote. A request takes one answer, only people of its organization see it, and it expires when somebody removes the agent.

A call waits 20 seconds for its answer, and gets it within one second. After that, `execute` answers with the link for the user, and `resume` goes on later.

## Passkeys

A session proves that a browser belongs to a person, and an agent that controls this browser has the session too. When a person has a passkey, access-layer asks for it before each of these decisions:

- approve a call or a request for access, or grant access directly
- create a token, or connect an MCP client as an agent
- show the value of a secret
- add an MCP server, or change its address, headers or sign-in, because the server gets the secrets in them
- invite somebody, or change the role of a member
- add or remove a passkey

Each confirmation is for one request with exactly this content. It works once and for five minutes, and the device has to check the person with a fingerprint, a face or a PIN. The audit log has an entry `decision.confirm` with the decision and the name of the passkey. Denying, revoking and deleting need no confirmation. Neither does the sign-in to an MCP server that somebody added, because an agent needs a grant for its tools.

The first passkey needs a sign-in from the last ten minutes. People without a passkey decide with their session alone, so every administrator should add one. An administrator without a passkey can still give access from a browser that an agent controls.

The prompt of the device shows the address of the server and not what the person confirms. An agent in the browser can put its own request behind a click of the person. To show the decision on another device, set `confirmDecision`, which replaces passkeys for the whole server. It gets the arguments of a call. access-layer replaces secrets in them with the same limits as in the audit log.

Passkeys belong to the host name in `ACCESS_LAYER_URL` and stop working when it changes. An operator removes the passkeys of a person who lost them:

```bash
access-layer remove-passkeys ada@example.com
```

## Limits

These limits protect the memory of the server:

| What                                                   | Limit                                                            |
| ------------------------------------------------------ | ---------------------------------------------------------------- |
| A request, or an answer of an MCP server               | 2 MB                                                             |
| A request to `/api/auth`                               | 64 KB                                                            |
| Programs at the same time on one server                | 8 for an agent, 16 for an organization                           |
| Memory of a program and the answers that it holds      | 64 MB inside QuickJS, about 180 MB of the server                 |
| Open calls of a program, others wait                   | 50, with 2 million characters of arguments                       |
| Arguments of all open calls of an organization         | 16 million characters                                            |
| Arguments of a call that a person has to approve       | 50,000 characters                                                |
| Result of a program                                    | 200 KB                                                           |
| Name of a secret                                       | 128 characters                                                   |
| Value of a secret                                      | 65,536 characters                                                |
| Secrets of an organization                             | 2,000                                                            |
| Description of a tool                                  | 100,000 characters                                               |
| Descriptions of all tools of an organization           | 2 million characters                                             |
| Types of a tool in an answer of `search`               | 20,000 characters and 20 levels, plus one line for each argument |
| Description in an answer of `search`                   | 1,200 characters for a tool, 300 for an argument                 |
| Name of a project, server or agent                     | 80 characters                                                    |
| Capability                                             | 300 characters                                                   |
| Reason                                                 | 1,000 characters                                                 |
| Text in an entry of the audit log                      | 5,000 characters, and longer ones are cut                        |
| Note                                                   | 4,000 characters                                                 |
| All headers of an MCP server, or all limits of a grant | 10,000 characters                                                |

In the types of a tool, each type counts as at least 10 characters. What does not fit becomes `unknown`.

When two names in the arguments or in the answer of a call become equal, because they are cut or contain a secret, the second one gets a number, like `name (2)`.

A program counts until its last call ended. An agent with many large calls can still slow the server down for everybody until somebody removes the agent. With `ACCESS_LAYER_SIGNUPS=open`, anybody who can reach the server can create such an agent, so set it only when you trust all of them.

## Requests to MCP servers

access-layer refuses private, loopback, link-local and other special addresses, IPv6 addresses outside of `2000::/3`, and IPv6 addresses that carry an IPv4 address. It checks what DNS answers, and it connects to the address that it checked. `ACCESS_LAYER_ALLOW_PRIVATE_NETWORK=true` turns this off for servers in your own network.

## Audit log

Each entry contains the hash of the one before it, and the log keeps the number and the hash of the newest one. So it shows whether somebody changed, removed or added an entry. The page Audit log checks the chain and names the first entry that does not fit. Somebody who can write to the database can also compute a new chain, or remove the newest entries and set the log back, so send a copy to another system when you need proof against your own operators.

`ACCESS_LAYER_AUDIT_OTLP_URL`, or `audit: { sinks: [otlp({ url })] }` in code, sends the copy to an OpenTelemetry endpoint as JSON over HTTP. Each entry is one log record with the action as its event name and these attributes:

| Attribute                                                | Value                                                             |
| -------------------------------------------------------- | ----------------------------------------------------------------- |
| `audit.organization.id`                                  | The organization. Each one has a log of its own.                  |
| `audit.seq`                                              | The number of the entry, without gaps                             |
| `audit.action`, `audit.target`, `audit.outcome`          | What happened. The outcome is `ok`, `pending`, `denied`, `error`. |
| `audit.actor.type`, `audit.actor.id`, `audit.actor.name` | Who did it                                                        |
| `audit.detail`                                           | The details as JSON                                               |
| `audit.hash`                                             | The hash of the entry, which also covers the hash before it       |

A sink gets each entry at least once, in the order of the log, after the database saved it. No change waits for a sink. access-layer stores how far each sink is, so entries come again when the sink fails or the server stops, and an entry can arrive twice. After a timeout or a `429` they come in smaller batches. The organization and `audit.seq` together identify it. Entries by the system have no `audit.actor.id` attribute. The hash covers it as `null`. A sink with a new name first gets the whole log, and a new URL under the same name gets only the entries that the old one didn't have yet. The next change, the next attempt or the maintenance sends what is missing. When an endpoint takes a request but refuses some of its entries, or refuses a single one with a 413 or with a 400 that isn't a web page, access-layer logs an error and goes on with the next entry.

The log has the arguments of tool calls. access-layer replaces the current values of secrets that the agent has read. It cannot recognize an earlier value, one with fewer than six characters, or a secret from anywhere else. `ACCESS_LAYER_REDACT_ARGUMENTS=true` leaves the arguments out.

A change and its entry are saved together, or neither. The entry of a grant names the agent, how its calls are approved, the limits on arguments, and when the grant ends. The entry of a request has the reason and the time that the agent asked for, and the entry of an answer has the approval and the reason. Refused changes write no entry.
