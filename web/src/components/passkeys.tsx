import { useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Time } from "@/components/bits.tsx";
import { ConfirmButton, FormDialog, text, TextField } from "@/components/form.tsx";
import { Empty, Row, Rows, Section } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { callApi } from "@/lib/api.ts";
import { createPasskey } from "@/lib/passkey.ts";
import { passkeysQuery } from "@/lib/queries.ts";
import { useAction } from "@/lib/use-action.ts";

export const Passkeys = () => {
  const { data: passkeys } = useSuspenseQuery(passkeysQuery);
  const [adding, setAdding] = useState(false);
  const add = useAction({
    inlineError: true,
    run: async (data: FormData) => {
      const created = await createPasskey(await callApi(({ account }) => account.startPasskey()));
      const payload = { name: text(data, "name"), ...created };
      return callApi(({ account }) => account.addPasskey({ payload }));
    },
    done: ({ name }) => `Added ${name}`,
    onDone: () => setAdding(false),
  });
  const remove = useAction({
    run: (id: string) => callApi(({ account }) => account.removePasskey({ params: { id } })),
    done: "Removed the passkey",
  });
  return (
    <Section
      title="Passkeys"
      action={
        <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
          Add passkey
        </Button>
      }
    >
      {passkeys.length === 0 ? (
        <Empty>
          With a passkey, your device asks you before you give access or see a secret. An agent that
          controls your browser cannot approve its own requests then.
        </Empty>
      ) : (
        <Rows>
          {passkeys.map(({ id, name, createdAt, lastUsedAt }) => (
            <Row key={id}>
              <span className="min-w-0 flex-1 basis-56">
                <span className="font-medium">{name}</span>
                <span className="block text-muted-foreground">
                  Added <Time value={createdAt} />
                  {" · "}
                  {lastUsedAt ? (
                    <>
                      Used <Time value={lastUsedAt} />
                    </>
                  ) : (
                    "Never used"
                  )}
                </span>
              </span>
              <ConfirmButton
                label="Remove"
                title={`Remove ${name}?`}
                description={
                  passkeys.length === 1
                    ? "It is your only one. After that, everybody who controls your browser can give access in your name."
                    : "Your other passkeys continue to work."
                }
                pending={remove.isPending}
                onConfirm={() => remove.mutate(id)}
              />
            </Row>
          ))}
        </Rows>
      )}
      {adding ? (
        <FormDialog
          open
          onOpenChange={setAdding}
          title="Add a passkey"
          submit="Add passkey"
          pending={add.isPending}
          error={add.error}
          onSubmit={add.mutate}
        >
          <TextField
            label="Name"
            name="name"
            required
            autoFocus
            maxLength={80}
            placeholder="My laptop"
          />
        </FormDialog>
      ) : null}
    </Section>
  );
};
