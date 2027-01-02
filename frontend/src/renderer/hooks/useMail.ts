import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";

export type MailState = components["schemas"]["MailResponse"];
export type MailProblem = components["schemas"]["MailProblemResponse"];
export type MailSignInStatus = components["schemas"]["MailSignInStatusResponse"];

export type UnderstoodMail = components["schemas"]["ControllersUnderstoodMailResponse"];

export const mailQueryKey = ["mail"] as const;
export const understoodMailQueryKey = ["mail", "understood"] as const;

/** The mail the assistant looked at, with its own summary line. For the owner only; it is not on the Stand. */
export function useUnderstoodMail(enabled: boolean) {
	return useQuery({
		queryKey: understoodMailQueryKey,
		enabled,
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/mail/understood");
			if (error || !data) throw apiErrorException(error);
			return data.mails;
		},
		retry: 0,
	});
}

/** Reading the owner's mail: which mailboxes are connected and the few settings. */
export function useMail() {
	return useQuery({
		queryKey: mailQueryKey,
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/mail");
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		retry: 1,
		refetchInterval: 30_000,
	});
}

/** What the daemon says about pasted values, at once and without saving them. */
export async function checkMailClient(clientId: string, clientSecret: string): Promise<MailProblem[]> {
	const { data, error } = await apiClient.POST("/api/v1/mail/client/check", { body: { clientId, clientSecret } });
	if (error || !data) throw apiErrorException(error);
	return data.problems;
}

/** Ask how a sign-in that was started is doing. */
export async function mailSignInStatus(id: string): Promise<MailSignInStatus> {
	const { data, error } = await apiClient.GET("/api/v1/mail/sign-in/{signInId}", { params: { path: { signInId: id } } });
	if (error || !data) throw apiErrorException(error);
	return data;
}

/** The owner's changes. Each one re-reads the state: the daemon is the source of truth. */
export function useMailActions() {
	const queryClient = useQueryClient();
	const refresh = () => queryClient.invalidateQueries({ queryKey: mailQueryKey });

	const saveClient = useMutation({
		mutationFn: async (input: { clientId: string; clientSecret: string }) => {
			const { error } = await apiClient.PUT("/api/v1/mail/client", { body: input });
			if (error) throw apiErrorException(error);
		},
		onSuccess: refresh,
	});
	const setNotifySender = useMutation({
		mutationFn: async (notifySender: boolean) => {
			const { error } = await apiClient.PATCH("/api/v1/mail", { body: { notifySender } });
			if (error) throw apiErrorException(error);
		},
		onSuccess: refresh,
	});
	const setUnderstandMail = useMutation({
		mutationFn: async (understandMail: boolean) => {
			const { error } = await apiClient.PATCH("/api/v1/mail", { body: { understandMail } });
			if (error) throw apiErrorException(error);
		},
		onSuccess: refresh,
	});
	const startSignIn = useMutation({
		mutationFn: async () => {
			const { data, error } = await apiClient.POST("/api/v1/mail/sign-in");
			if (error || !data) throw apiErrorException(error);
			return data;
		},
	});
	const removeAccount = useMutation({
		mutationFn: async (id: string) => {
			const { error } = await apiClient.DELETE("/api/v1/mail/accounts/{accountId}", { params: { path: { accountId: id } } });
			if (error) throw apiErrorException(error);
		},
		onSuccess: refresh,
	});
	const wipe = useMutation({
		mutationFn: async () => {
			const { error } = await apiClient.DELETE("/api/v1/mail");
			if (error) throw apiErrorException(error);
		},
		onSuccess: refresh,
	});

	return { saveClient, setNotifySender, setUnderstandMail, startSignIn, removeAccount, wipe, refresh };
}
