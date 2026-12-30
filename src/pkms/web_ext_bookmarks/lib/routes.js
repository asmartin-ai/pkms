export const ROUTES = [
  {
    id: "act",
    key: "1",
    label: "Act",
    hint: "Something to do. Becomes a task in your PKMS inbox.",
  },
  {
    id: "reference",
    key: "2",
    label: "Vault",
    hint: "Worth finding again. Goes to your PKMS inbox for the vault.",
  },
  {
    id: "life-os",
    key: "3",
    label: "Life OS",
    hint: "Shapes a plan or project. Goes to your PKMS inbox, marked for life-os.",
  },
  {
    id: "read",
    key: "4",
    label: "Read",
    hint: "Read or watch it later. Goes to content-hoarder.",
  },
  { id: "fun", key: "5", label: "Fun", hint: "Keep it for the joy. Goes to content-hoarder." },
  {
    id: "let-go",
    key: "6",
    label: "Let go",
    hint: "Nothing to do with it. The bookmark on X stays as it is.",
  },
];

export const ROUTE_IDS = ROUTES.map((route) => route.id);
