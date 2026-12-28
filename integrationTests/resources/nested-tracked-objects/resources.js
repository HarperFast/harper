import { tables } from 'harper';

const { Person } = tables;

// each handler edits nested objects the way plain JavaScript objects are edited
const edits = {
	spread(person) {
		person.profile = { ...person.profile, note: 'x' };
		person.address = { ...person.address, city: 'Oslo' };
		person.nickname = { ...person.nickname, short: 'A' };
		person.pets[0] = { ...person.pets[0], age: 4 };
	},
	delete(person) {
		delete person.profile.theme;
		delete person.address.city;
		delete person.nickname.full;
		delete person.pets[0].name;
		person.profile.temporary = 1;
		delete person.profile.temporary;
	},
	read(person) {
		return {
			profile: Object.keys(person.profile),
			address: Object.entries(person.address).map(([key]) => key),
			nickname: Object.assign({}, person.nickname),
			pet: 'name' in person.pets[0] && Object.hasOwn(person.pets[0], 'name'),
			ownRealm: Object.getPrototypeOf({}) !== Object.getPrototypeOf(JSON.parse('{}')),
		};
	},
};

export class Edit extends Person {
	static async post(target, data) {
		const { edit } = await data;
		const person = await Person.update(target.id);
		return edits[edit](person) ?? { edited: edit };
	}
}

export class EditInstance extends Person {
	static loadAsInstance = true;
	async post(data) {
		this.update();
		return edits[data.edit](this) ?? { edited: data.edit };
	}
}
