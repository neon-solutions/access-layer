/** The variables that have a value. An empty one would replace the value of the last deploy. */
export const optional = (names: ReadonlyArray<string>) =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = process.env[name];
      return value ? [[name, { value }]] : [];
    }),
  );
