export interface Packument {
  readonly versions?: Readonly<Record<string, { readonly gitHead?: string }>>;
  /** Also has the versions that somebody unpublished. npm refuses to publish those again. */
  readonly time?: Readonly<Record<string, string>>;
}

export type ReleasePlan =
  | { readonly action: "publish" | "ensure-release"; readonly version: string }
  | { readonly action: "skip"; readonly reason: string };

type Version = readonly [major: number, minor: number, patch: number];

const parse = (text: string): Version | undefined => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/u.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
};

const compare = (left: Version, right: Version) =>
  left[0] - right[0] || left[1] - right[1] || left[2] - right[2];

const nextPatch = ([major, minor, patch]: Version): Version => [major, minor, patch + 1];

/** The version in package.json when it is new, or else the next patch. */
export const nextVersion = (
  packageVersion: string,
  { versions = {}, time = {} }: Packument,
  tags: ReadonlyArray<string>,
) => {
  const wanted = parse(packageVersion);
  if (!wanted) throw new Error(`package.json has the version ${packageVersion}. Use X.Y.Z.`);
  const [latest] = [...Object.keys(versions), ...tags]
    .map(parse)
    .filter((version) => version !== undefined)
    .toSorted((left, right) => compare(right, left));
  let next = latest && compare(wanted, latest) <= 0 ? nextPatch(latest) : wanted;
  while (next.join(".") in time) next = nextPatch(next);
  return next.join(".");
};

export const planRelease = (input: {
  readonly packageVersion: string;
  readonly packument: Packument;
  readonly tags: ReadonlyArray<string>;
  readonly head: string;
  readonly main: string;
}): ReleasePlan => {
  if (input.head !== input.main) {
    return { action: "skip", reason: `main moved on to ${input.main}` };
  }
  const published = Object.entries(input.packument.versions ?? {}).find(
    ([, { gitHead }]) => gitHead === input.head,
  );
  return published
    ? { action: "ensure-release", version: published[0] }
    : {
        action: "publish",
        version: nextVersion(input.packageVersion, input.packument, input.tags),
      };
};
