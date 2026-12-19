//! `/users/roles` — the envelope and the catalog it carries.
//!
//! The page crashed with `Cannot read properties of undefined (reading 'permissions')`
//! because this route answered a bare array while the hook expected `data.catalog`.
//! Both sides compiled; nothing compared them. So the tests here are about the shape,
//! which is what a route test can actually hold: the handler's own body is a query,
//! but the envelope and the catalog are pure.

use serde_json::json;

use super::catalog_json;

/// The three lists travel together and under the names the page reads.
#[test]
fn the_envelope_is_roles_plus_a_catalog() {
    let envelope = json!({ "roles": [], "catalog": catalog_json() });
    assert!(envelope["roles"].is_array());
    assert!(envelope["catalog"]["permissions"].is_array());
    assert!(envelope["catalog"]["templates"].is_array());
}

/// One entry per enforced permission, each with the copy the editor renders.
///
/// A row without a label is a checkbox with no text, and a row without a group falls
/// out of the grouped layout entirely — both are silent in the browser.
#[test]
fn every_permission_row_has_copy_and_a_group() {
    let catalog = catalog_json();
    let permissions = catalog["permissions"].as_array().expect("permissions is an array");
    assert_eq!(permissions.len(), wp_types::ALL_PERMISSIONS.len());
    for row in permissions {
        for field in ["key", "label", "description", "group"] {
            let value = row[field].as_str().unwrap_or_default();
            assert!(!value.trim().is_empty(), "{field} is blank in {row}");
        }
    }
}

/// The seventeen keys are the ones the server enforces, not a hand-copied subset.
#[test]
fn the_catalog_names_exactly_the_enforced_keys() {
    let catalog = catalog_json();
    let keys: Vec<&str> = catalog["permissions"]
        .as_array()
        .expect("permissions is an array")
        .iter()
        .filter_map(|row| row["key"].as_str())
        .collect();
    for permission in wp_types::ALL_PERMISSIONS {
        assert!(keys.contains(&permission.as_str()), "{} is missing", permission.as_str());
    }
    assert_eq!(keys.len(), wp_types::ALL_PERMISSIONS.len());
}

/// The templates are what "start from a role" prefills, so the ids must be the three
/// the server seeds — an id the seeder does not know is a template that grants nothing.
#[test]
fn the_templates_are_the_three_seeded_roles() {
    let catalog = catalog_json();
    let templates = catalog["templates"].as_array().expect("templates is an array");
    let ids: Vec<&str> = templates.iter().filter_map(|row| row["id"].as_str()).collect();
    assert_eq!(ids, vec!["viewer", "operator", "admin"]);
    for row in templates {
        assert!(row["permissions"].is_array(), "{row} has no permission list");
        assert!(!row["label"].as_str().unwrap_or_default().is_empty(), "{row} has no label");
    }
}

/// The roles list joins grouped holder counts in the base query, preserving the old order.
#[test]
fn list_loads_holder_counts_in_one_statement() {
    let sql = super::LIST_SQL;
    assert!(sql.contains("SELECT r.*"), "{sql}");
    assert!(sql.contains("FROM users GROUP BY role_id"), "{sql}");
    assert!(sql.contains("AS holder_count"), "{sql}");
    assert!(sql.contains("ORDER BY r.system DESC, r.name ASC"), "{sql}");
}
