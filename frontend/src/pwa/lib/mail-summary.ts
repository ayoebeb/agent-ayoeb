import { useQuery } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { ApiError } from "./api";
import { useAppSession } from "./session-context";

// De samenvattingen die je assistent van je mail maakte. Ze staan nooit op de Stand
// (agents kunnen de Stand lezen); de pc geeft ze alleen aan jou, en de telefoon toont ze.

export type MailSummary = components["schemas"]["ControllersUnderstoodMailResponse"];

/** De samenvattingen van de laatste dagen. Een oudere pc kent de route niet: dat is "geen", geen fout. */
export function useMailSummaries(enabled: boolean) {
	const { api } = useAppSession();
	return useQuery({
		queryKey: ["mail-understood"],
		enabled,
		queryFn: async (): Promise<MailSummary[]> => {
			try {
				return (await api.get<{ mails: MailSummary[] }>("/api/v1/mail/understood")).mails;
			} catch (error) {
				if (error instanceof ApiError && [403, 404, 501].includes(error.status)) return [];
				throw error;
			}
		},
		networkMode: "always",
		retry: 0,
	});
}
