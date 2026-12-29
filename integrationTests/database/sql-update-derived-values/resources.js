// A resolver only application code can supply: a thread that has not loaded this file cannot compute it.
databases.billing.Invoice.setComputedAttribute('resolvedTag', (record) => `${record.status}/${record.amount}`);
