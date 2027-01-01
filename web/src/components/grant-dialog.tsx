import {
  Constraints,
  MAX_GRANTS,
  type McpServer,
  type Project,
  type Secret,
} from "@server/api/schema.ts";
import { useSuspenseQueries } from "@tanstack/react-query";
import { Schema } from "effect";
import { useId, useState } from "react";

import { Choice, Filter, type Option } from "@/components/bits.tsx";
import { FormDialog, text, TextField } from "@/components/form.tsx";
import {
  ApprovalField,
  GrantOptionFields,
  type GrantOptions,
} from "@/components/grant-options.tsx";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldLabel } from "@/components/ui/field";
import { callApi } from "@/lib/api.ts";
import { includes, plural } from "@/lib/format.ts";
import { projectsQuery, secretsQuery, serversQuery } from "@/lib/queries.ts";
import { useAction } from "@/lib/use-action.ts";

type Kind = "tools" | "secrets.read" | "secrets.write" | "everything" | "agents.grant";

const KINDS: ReadonlyArray<Option<Kind>> = [
  { value: "tools", label: "Call tools" },
  { value: "secrets.read", label: "Read secrets" },
  { value: "secrets.write", label: "Change secrets" },
  { value: "everything", label: "Use everything" },
  { value: "agents.grant", label: "Give access to other agents" },
];

interface Item {
  readonly name: string;
  readonly hint?: string | undefined;
}

/** These need no choice of a server, project or item. */
const WIDE: Readonly<Partial<Record<Kind, string>>> = {
  everything:
    "All tools and secrets, including the ones that you add later. This replaces the other grants for tools and secrets of this agent, also the ones that ask for approval or limit arguments.",
  "agents.grant":
    "It can give other agents the tools and secrets that it may use itself without approval and without limits. The audit log shows each time.",
};

/** Everything in a server or project, or the checked items. */
const Items = ({
  all,
  noun,
  items,
  checked,
  onChange,
}: {
  readonly all: string;
  readonly noun: string;
  readonly items: ReadonlyArray<Item>;
  readonly checked: ReadonlySet<string>;
  readonly onChange: (checked: ReadonlySet<string>) => void;
}) => {
  const prefix = useId();
  const [query, setQuery] = useState("");
  const hasAll = checked.has("*");
  const shown = [
    ...(query === "" || hasAll ? [{ name: "*", hint: undefined }] : []),
    ...items.filter(({ name, hint }) => includes(query, name, hint)),
  ];
  const toggle = (name: string, on: boolean) => {
    if (name === "*") return onChange(new Set(on ? ["*"] : []));
    const next = new Set(checked);
    if (on) next.add(name);
    else next.delete(name);
    onChange(next);
  };
  return (
    <div className="space-y-2">
      {items.length > 10 ? (
        <Filter label={`Search ${plural(items.length, noun)}`} value={query} onChange={setQuery} />
      ) : null}
      {shown.length === 0 ? (
        <p className="text-muted-foreground">{`Nothing matches "${query}".`}</p>
      ) : null}
      <div className="max-h-[min(16rem,40dvh)] divide-y overflow-y-auto rounded-lg border empty:hidden">
        {shown.map(({ name, hint }) => (
          <label
            key={name}
            htmlFor={`${prefix}-${name}`}
            className="flex cursor-pointer items-start gap-3 px-3 py-2 text-sm max-md:py-2.5 hover:bg-accent/50 has-disabled:cursor-default has-disabled:opacity-50"
          >
            <Checkbox
              id={`${prefix}-${name}`}
              className="mt-0.5"
              checked={hasAll || checked.has(name)}
              disabled={
                name !== "*" && (hasAll || (checked.size >= MAX_GRANTS && !checked.has(name)))
              }
              onCheckedChange={(on) => toggle(name, on)}
            />
            <span className="min-w-0 flex-1">
              {name === "*" ? (
                all
              ) : (
                <span className="font-mono text-[0.8rem] wrap-anywhere">{name}</span>
              )}
              {hint ? <span className="line-clamp-1 text-muted-foreground">{hint}</span> : null}
            </span>
          </label>
        ))}
      </div>
      {checked.size >= MAX_GRANTS ? (
        <p className="text-muted-foreground">
          {`You can grant ${MAX_GRANTS} at a time. Grant the others afterwards, or choose all.`}
        </p>
      ) : null}
    </div>
  );
};

const parseConstraints = (value: string) => {
  if (value === "") return {};
  try {
    return { constraints: Schema.decodeUnknownSync(Constraints)(JSON.parse(value)) };
  } catch {
    throw new Error(
      'Write the argument limits as JSON, such as {"owner": "acme", "repo": {"in": ["api", "web"]}} or {"amount": {"max": 100}}.',
    );
  }
};

const GrantForm = ({
  agent,
  servers,
  projects,
  secrets,
  onClose,
}: {
  readonly agent: { readonly id: string; readonly name: string };
  readonly servers: ReadonlyArray<McpServer>;
  readonly projects: ReadonlyArray<Project>;
  readonly secrets: ReadonlyArray<Secret>;
  readonly onClose: () => void;
}) => {
  const [kind, setKind] = useState<Kind>(servers.length > 0 ? "tools" : "secrets.read");
  const [server, setServer] = useState(servers[0]?.slug ?? "");
  const [project, setProject] = useState(projects[0]?.slug ?? "default");
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [options, setOptions] = useState<GrantOptions>({ approval: "auto", minutes: null });
  const isTools = kind === "tools";
  const scope = isTools ? server : project;
  const items: ReadonlyArray<Item> = isTools
    ? (servers.find(({ slug }) => slug === server)?.tools ?? []).map(({ name, description }) => ({
        name,
        hint: description,
      }))
    : secrets
        .filter((secret) => secret.project === project)
        .map(({ name, note }) => ({ name, hint: note }));
  const names = [...checked];
  const wide = WIDE[kind];
  const limitsArguments = isTools && names.length === 1 && !checked.has("*");
  const grant = useAction({
    inlineError: true,
    run: async (data: FormData) => {
      const reason = text(data, "reason");
      const params = { id: agent.id };
      const shared = {
        approval: options.approval,
        ...(options.minutes === null ? {} : { expiresInMinutes: options.minutes }),
        ...(reason === "" ? {} : { reason }),
      };
      if (kind === "everything") {
        const { expiresInMinutes: _, ...payload } = shared;
        await callApi(({ agents }) => agents.grantEverything({ params, payload }));
        return;
      }
      if (kind === "agents.grant") {
        await callApi(({ agents }) =>
          agents.grant({ params, payload: { ...shared, capability: kind } }),
        );
        return;
      }
      const [first, ...others] = names.map((name) => `${kind}.${scope}.${name}`);
      if (first === undefined) return;
      if (others.length > 0) {
        await callApi(({ agents }) =>
          agents.grantMany({ params, payload: { ...shared, capabilities: [first, ...others] } }),
        );
        return;
      }
      const constraints = limitsArguments ? parseConstraints(text(data, "constraints")) : {};
      await callApi(({ agents }) =>
        agents.grant({ params, payload: { ...shared, ...constraints, capability: first } }),
      );
    },
    onDone: onClose,
  });
  const restart =
    <Value,>(set: (value: Value) => void) =>
    (value: Value) => {
      set(value);
      setChecked(new Set());
    };
  return (
    <FormDialog
      open
      wide
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={`Grant access to ${agent.name}`}
      submit={
        wide !== undefined || names.length === 0 || checked.has("*")
          ? "Grant"
          : `Grant ${plural(names.length, isTools ? "tool" : "secret")}`
      }
      pending={grant.isPending || (wide === undefined && names.length === 0)}
      error={grant.error}
      onSubmit={grant.mutate}
    >
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="grant-kind">Access</FieldLabel>
          <Choice id="grant-kind" value={kind} onChange={restart(setKind)} options={KINDS} />
        </Field>
        {wide === undefined ? (
          <Field>
            <FieldLabel htmlFor="grant-scope">{isTools ? "Server" : "Project"}</FieldLabel>
            {isTools ? (
              <Choice
                id="grant-scope"
                value={server}
                onChange={restart(setServer)}
                options={servers.map(({ slug, name }) => ({ value: slug, label: name }))}
              />
            ) : (
              <Choice
                id="grant-scope"
                value={project}
                onChange={restart(setProject)}
                options={projects.map(({ slug, name }) => ({ value: slug, label: name }))}
              />
            )}
          </Field>
        ) : null}
      </div>
      {wide !== undefined ? (
        <p className="text-muted-foreground">{wide}</p>
      ) : isTools && servers.length === 0 ? (
        <p className="text-muted-foreground">Add an MCP server first.</p>
      ) : (
        <Items
          key={`${kind}-${scope}`}
          all={isTools ? "All tools, including new ones" : "All secrets, including new ones"}
          noun={isTools ? "tool" : "secret"}
          items={items}
          checked={checked}
          onChange={setChecked}
        />
      )}
      {kind === "everything" ? (
        <ApprovalField
          value={options.approval}
          onChange={(approval) => setOptions({ ...options, approval })}
        />
      ) : (
        <GrantOptionFields value={options} onChange={setOptions} />
      )}
      {limitsArguments ? (
        <TextField
          label="Argument limits"
          name="constraints"
          spellCheck={false}
          className="font-mono md:text-[0.8rem]"
          placeholder='{"owner": "acme", "repo": {"in": ["api", "web"]}}'
          hint="Optional. JSON with allowed values, or eq, in, not_in, min and max for each argument."
        />
      ) : null}
      <TextField label="Reason" name="reason" hint="Optional. It appears in the audit log." />
    </FormDialog>
  );
};

export const GrantDialog = (props: {
  readonly agent: { readonly id: string; readonly name: string };
  readonly onClose: () => void;
}) => {
  const [{ data: servers }, { data: projects }, { data: secrets }] = useSuspenseQueries({
    queries: [serversQuery, projectsQuery, secretsQuery],
  });
  return <GrantForm {...props} servers={servers} projects={projects} secrets={secrets} />;
};
