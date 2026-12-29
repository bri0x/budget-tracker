/// <reference path="../pb_data/types.d.ts" />
// Adds `created` and `updated` timestamps to every collection. The app uses `updated`
// to spot when someone else changed a record while you were editing it.
// Existing records start with empty timestamps; they fill in the next time each is saved.
const COLLECTIONS = ["people", "category_data", "income", "transactions", "standard_budgets", "monthly_budgets"];

migrate((app) => {
  for (const name of COLLECTIONS) {
    const collection = app.findCollectionByNameOrId(name);
    let changed = false;
    if (!collection.fields.getByName("created")) {
      collection.fields.add(new AutodateField({ name: "created", onCreate: true, onUpdate: false }));
      changed = true;
    }
    if (!collection.fields.getByName("updated")) {
      collection.fields.add(new AutodateField({ name: "updated", onCreate: true, onUpdate: true }));
      changed = true;
    }
    if (changed) app.save(collection);
  }
}, (app) => {
  for (const name of COLLECTIONS) {
    const collection = app.findCollectionByNameOrId(name);
    collection.fields.removeByName("created");
    collection.fields.removeByName("updated");
    app.save(collection);
  }
});
