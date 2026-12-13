export type MessageFilter = "all" | "pending" | "active" | "done";

export type MessageFilterOption = Readonly<{ id: MessageFilter; label: string }>;

export type QuestionSummary = Readonly<{ total: number; unanswered: number }>;

export type FilterableMessage = {
  id?: number | string | null;
  text?: string | null;
  sender?: string | null;
  to?: string | null;
  status?: string | null;
  task?: { status?: string | null; closed?: boolean | null } | null;
};

export const MSG_FILTERS: readonly MessageFilterOption[];
export function normalizeFilter(filter: string | null | undefined): MessageFilter;
export function messageWorkState(message: FilterableMessage | null | undefined, answered?: QuestionSummary | null): MessageFilter | null;
export function matchesSearch(message: FilterableMessage | null | undefined, query: string | null | undefined): boolean;
export function matchesState(message: FilterableMessage | null | undefined, filter: string, answered?: QuestionSummary | null): boolean;
export function filterMessages(
  messages: readonly FilterableMessage[],
  options?: {
    query?: string;
    filter?: string;
    answeredOf?: ((message: FilterableMessage) => QuestionSummary | null) | null;
  },
): FilterableMessage[];
