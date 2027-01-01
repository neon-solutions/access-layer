import type { McpServer, Secret, ServerAuth } from "@server/api/schema.ts";
import { useQuery } from "@tanstack/react-query";
import { PlusIcon, XIcon } from "lucide-react";
import { useId, useState } from "react";

import { Choice, type Option } from "@/components/bits.tsx";
import { FormDialog, text, TextField } from "@/components/form.tsx";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { callApi } from "@/lib/api.ts";
import { toSlug } from "@/lib/format.ts";
import { secretsQuery } from "@/lib/queries.ts";
import { useAction } from "@/lib/use-action.ts";

const AUTH: ReadonlyArray<Option<ServerAuth>> = [
  { value: "oauth", label: "Sign in with OAuth" },
  { value: "headers", label: "API key in a header" },
  { value: "none", label: "No authentication" },
];

/** `${secrets.STRIPE_KEY}`, or with the project for every project but `default`. */
const reference = ({ project, name }: Secret) =>
  `\${secrets.${project === "default" ? "" : `${project}.`}${name}}`;

interface Header {
  readonly id: string;
  readonly name: string;
  readonly value: string;
}

const newHeader = (name = "", value = ""): Header => ({ id: crypto.randomUUID(), name, value });

const Headers = ({
  headers,
  onChange,
  secrets,
}: {
  readonly headers: ReadonlyArray<Header>;
  readonly onChange: (headers: ReadonlyArray<Header>) => void;
  readonly secrets: ReadonlyArray<Secret>;
}) => {
  const list = useId();
  const change = (id: string, changes: Partial<Header>) =>
    onChange(headers.map((header) => (header.id === id ? { ...header, ...changes } : header)));
  return (
    <Field>
      <FieldLabel>Headers</FieldLabel>
      <datalist id={list}>
        {secrets.flatMap((secret) => [
          <option key={secret.id} value={`Bearer ${reference(secret)}`} />,
          <option key={`${secret.id}-plain`} value={reference(secret)} />,
        ])}
      </datalist>
      <div className="grid grid-cols-1 gap-3">
        {headers.map(({ id, name, value }) => (
          <div
            key={id}
            className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[9rem_minmax(0,1fr)_auto]"
          >
            <Input
              aria-label="Header name"
              className="font-mono md:text-[0.8rem]"
              value={name}
              required
              onChange={(event) => change(id, { name: event.target.value })}
            />
            <Input
              aria-label="Header value"
              className="font-mono max-sm:col-span-2 md:text-[0.8rem]"
              value={value}
              required
              list={list}
              placeholder="Bearer ${secrets.API_KEY}"
              onChange={(event) => change(id, { value: event.target.value })}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="max-sm:col-start-2 max-sm:row-start-1"
              aria-label="Remove header"
              onClick={() => onChange(headers.filter((header) => header.id !== id))}
            >
              <XIcon />
            </Button>
          </div>
        ))}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="justify-self-start"
          onClick={() => onChange([...headers, newHeader()])}
        >
          <PlusIcon /> Add header
        </Button>
      </div>
      <FieldDescription>
        Write a secret as {"${secrets.NAME}"} or {"${secrets.project.NAME}"}. Agents see neither the
        header nor the value.
      </FieldDescription>
    </Field>
  );
};

export const ServerDialog = ({
  server,
  onClose,
  onSaved,
}: {
  /** Changes this server, or adds one. */
  readonly server?: McpServer | undefined;
  readonly onClose: () => void;
  readonly onSaved?: (server: McpServer) => void | Promise<void>;
}) => {
  const [auth, setAuth] = useState<ServerAuth>(server?.auth ?? "oauth");
  const [headers, setHeaders] = useState<ReadonlyArray<Header>>(() => {
    const entries = Object.entries(server?.headers ?? {});
    return entries.length > 0
      ? entries.map(([name, value]) => newHeader(name, value))
      : [newHeader("Authorization")];
  });
  const [slug, setSlug] = useState("");
  const { data: secrets = [] } = useQuery(secretsQuery);
  const save = useAction({
    inlineError: true,
    run: (data: FormData) => {
      const oauth = {
        clientId: text(data, "clientId"),
        clientSecret: text(data, "clientSecret"),
        scope: text(data, "scope"),
      };
      const payload = {
        name: text(data, "name"),
        url: text(data, "url"),
        auth,
        headers:
          auth === "headers"
            ? Object.fromEntries(headers.map(({ name, value }) => [name.trim(), value.trim()]))
            : {},
        oauth:
          auth === "oauth"
            ? Object.fromEntries(Object.entries(oauth).filter(([, value]) => value !== ""))
            : {},
      };
      return server
        ? callApi((api) => api.servers.update({ params: { id: server.id }, payload }))
        : callApi((api) =>
            api.servers.create({ payload: { ...payload, slug: text(data, "slug") } }),
          );
    },
    onDone: async (saved) => {
      onClose();
      await onSaved?.(saved);
    },
  });
  return (
    <FormDialog
      open
      wide
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={server ? server.name : "Add an MCP server"}
      submit={server ? "Save" : "Add server"}
      pending={save.isPending}
      error={save.error}
      onSubmit={save.mutate}
    >
      <TextField
        label="Address"
        name="url"
        type="url"
        required
        autoFocus={!server}
        spellCheck={false}
        defaultValue={server?.url}
        placeholder="https://mcp.example.com/mcp"
        hint="Streamable HTTP"
      />
      <div className={server ? "" : "grid grid-cols-1 gap-5 sm:grid-cols-2"}>
        <Field>
          <FieldLabel htmlFor="server-name">Name</FieldLabel>
          <Input
            id="server-name"
            name="name"
            required
            defaultValue={server?.name}
            placeholder="GitHub"
            onChange={(event) => setSlug(toSlug(event.target.value, "_"))}
          />
        </Field>
        {server ? null : (
          <Field>
            <FieldLabel htmlFor="server-slug">Name in code</FieldLabel>
            <Input
              id="server-slug"
              name="slug"
              required
              spellCheck={false}
              className="font-mono md:text-[0.8rem]"
              pattern="[a-z][a-z0-9_\-]*"
              title="Lowercase letters, digits, dashes and underscores"
              value={slug}
              onChange={(event) => setSlug(event.target.value)}
            />
            <FieldDescription>It cannot change later.</FieldDescription>
          </Field>
        )}
      </div>
      <Field>
        <FieldLabel htmlFor="server-auth">Authentication</FieldLabel>
        <Choice id="server-auth" value={auth} onChange={setAuth} options={AUTH} />
        {auth === "oauth" ? (
          <FieldDescription>
            You sign in on the next page. access-layer refreshes the sign-in from then on.
          </FieldDescription>
        ) : null}
      </Field>
      {auth === "headers" ? (
        <Headers headers={headers} onChange={setHeaders} secrets={secrets} />
      ) : null}
      {auth === "oauth" ? (
        <details>
          <summary className="cursor-pointer text-sm text-muted-foreground hover:text-foreground">
            Use an OAuth client that you registered
          </summary>
          <div className="mt-4 grid grid-cols-1 gap-5">
            <TextField
              label="Client ID"
              name="clientId"
              autoComplete="off"
              defaultValue={server?.oauth.clientId}
            />
            <Field>
              <FieldLabel htmlFor="client-secret">Client secret</FieldLabel>
              <Input
                id="client-secret"
                name="clientSecret"
                list="secret-paths"
                autoComplete="off"
                className="font-mono md:text-[0.8rem]"
                defaultValue={server?.oauth.clientSecret}
                placeholder="default/OAUTH_CLIENT_SECRET"
              />
              <datalist id="secret-paths">
                {secrets.map(({ id, project, name }) => (
                  <option key={id} value={`${project}/${name}`} />
                ))}
              </datalist>
              <FieldDescription>The path of a secret, as project/NAME.</FieldDescription>
            </Field>
            <TextField label="Scope" name="scope" defaultValue={server?.oauth.scope} />
          </div>
        </details>
      ) : null}
    </FormDialog>
  );
};
