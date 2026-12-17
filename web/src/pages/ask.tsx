/**
 * Chief of Staff as its own page. The same chat also docks beside Quotes,
 * Negotiations, Orders, Products and Partners (see Shell).
 */
import { useNavigate, useSearch } from "@tanstack/react-router";
import { ChiefOfStaff } from "../components/chief-of-staff";

export function AskPage() {
  const { q: handed } = useSearch({ from: "/ask" });
  const nav = useNavigate({ from: "/ask" });
  return (
    <ChiefOfStaff
      variant="page"
      initialQuestion={handed ?? null}
      onInitialQuestionConsumed={() => {
        void nav({ search: { q: undefined }, replace: true });
      }}
    />
  );
}
