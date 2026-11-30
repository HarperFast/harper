import { Resource, tables, UrlElicitationRequiredError } from 'harper';

const requestIdSchema = {
	type: 'object',
	properties: { requestId: { type: 'string' } },
	required: ['requestId'],
};

export class PlanChange extends Resource {
	static mcpTools = [
		{
			name: 'change_plan',
			method: 'changePlan',
			description: 'Apply a plan change once the person has approved it',
			inputSchema: requestIdSchema,
		},
		{
			name: 'approve_plan_change',
			method: 'approve',
			description: 'Stands in for the approval page the elicitation URL opens',
			inputSchema: requestIdSchema,
		},
	];

	async changePlan({ requestId }) {
		const request = await tables.ChangeRequest.get(requestId);
		if (request?.status === 'approved') return { applied: requestId };
		// committed before the throw, so the approval page can find it
		if (!request) await tables.ChangeRequest.put({ id: requestId, status: 'pending' });
		throw new UrlElicitationRequiredError({
			elicitationId: requestId,
			url: `https://studio.example.com/change-requests/${requestId}?from=mcp`,
			message: 'Approve the new plan and its price.',
		});
	}

	async approve({ requestId }) {
		await tables.ChangeRequest.patch(requestId, { status: 'approved' });
		return { approved: requestId };
	}
}
