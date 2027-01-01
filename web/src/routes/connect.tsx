import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";

import { PlainForm, text, TextField } from "@/components/form.tsx";
import { Centered } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { callApi, callAuth } from "@/lib/api.ts";
import { plural } from "@/lib/format.ts";
import { agentsQuery } from "@/lib/queries.ts";
import { requireUser } from "@/lib/session.ts";
import { useAction } from "@/lib/use-action.ts";

const NEW = "new";

/** Where the client waits. Browsers show it nowhere else, and a name can lie. */
const clientHost = () => {
  const redirect = new URLSearchParams(window.location.search).get("redirect_uri") ?? "";
  if (!URL.canParse(redirect)) return "an unknown address";
  const { protocol, host } = new URL(redirect);
  return protocol === "http:" || protocol === "https:" ? host : `the app ${protocol}`;
};

/** Finishes the sign-in of an MCP client as `agentId`, and goes back to the client. */
const finish = async (agentId: string) => {
  const oauthQuery = window.location.search.slice(1);
  await callApi(({ agents }) => agents.chooseForClient({ payload: { agentId, oauthQuery } }));
  const next = await callAuth("/oauth2/continue", {
    postLogin: true,
    oauth_query: oauthQuery,
  });
  const url = new URL(String(next["url"]), window.location.origin);
  if (url.origin !== window.location.origin || url.pathname !== "/connect") return url.href;
  const consented = await callAuth("/oauth2/consent", {
    accept: true,
    oauth_query: url.search.slice(1),
  });
  return String(consented["url"]);
};

const Connect = () => {
  const { me } = Route.useRouteContext();
  const { data: agents } = useSuspenseQuery(agentsQuery);
  const usable = agents.filter(({ keypair }) => !keypair);
  const [choice, setChoice] = useState(usable[0]?.id ?? NEW);
  const connect = useAction({
    inlineError: true,
    run: async (data: FormData) => {
      const agentId =
        choice === NEW
          ? (await callApi((api) => api.agents.create({ payload: { name: text(data, "name") } })))
              .id
          : choice;
      return finish(agentId);
    },
    onDone: (url) => window.location.assign(url),
  });
  const deny = useAction({
    run: () =>
      callAuth("/oauth2/consent", {
        accept: false,
        oauth_query: window.location.search.slice(1),
      }),
    onDone: ({ url }) => window.location.assign(String(url)),
  });
  const options = [
    ...usable.map(({ id, name, activeGrants }) => ({
      id,
      name,
      hint: plural(activeGrants, "grant"),
    })),
    { id: NEW, name: "A new agent", hint: "Starts without access" },
  ];
  return (
    <Centered
      title="Connect an MCP client"
      description={
        <>
          The client at <span className="font-medium text-foreground">{clientHost()}</span> gets the
          access of the agent that you choose. You are signed in as {me.email}.
        </>
      }
    >
      <PlainForm
        submit="Connect"
        pending={connect.isPending || connect.isSuccess}
        error={connect.error}
        onSubmit={connect.mutate}
      >
        <fieldset className="min-w-0 divide-y overflow-hidden rounded-lg border">
          <legend className="sr-only">Agent</legend>
          {options.map(({ id, name, hint }) => (
            <label
              key={id}
              className="flex cursor-pointer items-center gap-3 px-3 py-2.5 text-sm hover:bg-accent/50"
            >
              <input
                type="radio"
                name="agent"
                value={id}
                checked={choice === id}
                onChange={() => setChoice(id)}
                className="shrink-0 accent-foreground"
              />
              <span className="min-w-0 flex-1">
                {name}
                <span className="block text-muted-foreground">{hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {choice === NEW ? (
          <TextField
            label="Name"
            name="name"
            required
            maxLength={80}
            placeholder="Claude on my laptop"
          />
        ) : null}
      </PlainForm>
      <Button variant="ghost" disabled={deny.isPending} onClick={() => deny.mutate()}>
        Cancel
      </Button>
    </Centered>
  );
};

export const Route = createFileRoute("/connect")({
  // The signed query of the authorization endpoint has to stay as it is.
  beforeLoad: async ({ context }) => ({
    me: await requireUser(
      context.queryClient,
      `${window.location.pathname}${window.location.search}`,
    ),
  }),
  loader: ({ context }) => context.queryClient.ensureQueryData(agentsQuery),
  component: Connect,
});
