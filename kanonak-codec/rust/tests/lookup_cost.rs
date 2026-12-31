//! A value written at an earlier version is found without parsing every key of
//! the schema (runtime#160). Parsing allocates and comparing text does not, so
//! the allocations of one read say which it was, where a clock would vary.

use kanonak_codec::{deserialize, enum_member};
use serde_json::{json, Map};
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

struct Counting;

thread_local! {
    static ALLOCATIONS: Cell<usize> = const { Cell::new(0) };
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let _ = ALLOCATIONS.try_with(|n| n.set(n.get() + 1));
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout)
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

fn allocations(run: impl FnOnce()) -> usize {
    let before = ALLOCATIONS.with(Cell::get);
    run();
    ALLOCATIONS.with(Cell::get) - before
}

#[test]
fn an_earlier_version_parses_only_its_own_name() {
    const SIZE: usize = 500;
    let uri = |version: &str, name: &str| format!("example.com/large@{version}/{name}");
    let (mut classes, mut members) = (Map::new(), Map::new());
    for i in 0..SIZE {
        let key = uri("1.5.0", &format!("Thing{i}"));
        classes.insert(key.clone(), json!({"typeUri": key, "props": {}}));
        members.insert(key, json!({}));
    }
    let set = uri("1.5.0", "Set");
    let schema = json!({"classes": classes, "enums": {set.clone(): {"typeUri": set, "members": members}}});
    let earlier = uri("1.4.0", "Thing7");
    let node = Map::from_iter([("$type".to_string(), json!(earlier))]);

    let read = allocations(|| assert!(deserialize(&node, &schema).is_ok()));
    assert!(read < SIZE / 5, "{read} allocations to read one of {SIZE} classes");
    let found = allocations(|| assert!(enum_member(&schema, &earlier).is_some()));
    assert!(found < SIZE / 5, "{found} allocations to find one of {SIZE} members");
}
