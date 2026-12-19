# Moriarty Native Engine — Coding Conventions

**Scope:** the C++ native engine subproject under `engine/` only.
**Authority:** `docs/Moriarty_0.2.0_Native_Engine_Specification.md` §19.4, and the maintainer's disposition of 16 December 2026.
**Status:** Mandatory. These conventions are not preferences.

These conventions apply to future native-engine implementation agents. They do not replace or modify any existing repository instruction, and the TypeScript extension's own conventions are unchanged.

## 1. Language and build

- C++20.
- CMake.
- Standard C++ containers, templates, ownership, timing and concurrency mechanisms wherever appropriate.
- RAII for resource lifetime management.
- Monotonic elapsed-time measurement (`std::chrono::steady_clock`).
- Host operating system thread scheduling.
- No general-purpose utility library introduced merely to reproduce functionality the standard library already provides.
- Bart's Lib is an architectural reference, not a source dependency.

## 1.1 Native C++ naming

Naming is standardized across the whole native subproject and applies to future
implementation work. It is mandatory, like the conventions above.

| Category | Convention | Example |
|---|---|---|
| Classes and types | PascalCase | `StateMachineList` |
| Functions and methods | camelCase | `currentState()` |
| Local variables and parameters | camelCase | `requestedState` |
| Private data members | camelCase with trailing underscore | `registeredCount_` |
| Protected data members | camelCase | `state` |
| Ordinary named constants | camelCase | `reservedRangeEnd` |
| State enum constants | UPPER_CASE | `REINITIALIZING` |
| Namespaces | lowercase | `moriarty::engine` |
| Source and header filenames | snake_case | `state_machine.cpp` |

Requirements:

1. Apply the convention consistently to the common infrastructure, every state
   machine implementation, the demonstration and the native tests.
2. Do not retain compatibility aliases for superseded names. There are no
   established external consumers requiring them.
3. Standard-library and third-party identifiers retain their original names.
4. The mandatory switch/case scope and break placement convention of §2 is
   unchanged by naming. It applies exactly as written.

The conventions of §2 through §10 are unaffected by this section.
## 2. Mandatory switch statement convention

Every state-specific `switch` statement is written exactly as below.

```cpp
switch (state)
{
    case bash::WAIT:
    {
        if (completed())
            state = bash::RESOLVE;
        else if (timedOut())
            state = system::ERROR;
    }

        break;

    case bash::RESOLVE:
    {
        resolve();
        state = bash::PERSIST;
    }

        break;

    default:
    {
        state = system::ERROR;
    }

        break;
}
```

Requirements:

1. Every `case` and `default` body has an explicit scope block.
2. Opening and closing braces occupy separate lines.
3. The normal terminating `break;` lies **outside** the case's scope block.
4. A blank line separates the closing brace from the terminating `break;`.
5. Switch-exiting `break;` statements are not buried within state execution bodies without explicit justification recorded at that site.
6. Implicit fallthrough is prohibited.
7. Compiler warnings are enabled, including `-Wimplicit-fallthrough` where the compiler supports it.

**Why this is not cosmetic.** The convention separates a state's execution body from the switch statement's control flow. Keeping `break;` outside the scope block makes the control-flow intent visible at a glance and makes accidental fallthrough, accidental skipping of execution, and accidentally shadowed declarations detectable rather than merely reviewable. Reviewers should treat a violation as a correctness defect, not a style nit.

## 3. State representation

- Each state machine owns its internal state.
- State identifiers use namespaced enums.
- `0x0000`–`0x00FF` are reserved for common system-defined states reused across implementations.
- Subsystem-specific states begin at `0x0100`.
- The reserved range is not prematurely populated.
- Individual state machines may define additional internal initialization, operational, error-handling and shutdown states as required.

## 4. State progression

- Each individual state determines its own progression.
- A state may remain, advance to another operational state, enter an error-handling state, enter a reinitialization state, enter a shutdown state, or reach a finished state after settling its responsibilities.
- There is no prescribed universal progression sequence.
- Ordinary `switch` statements implement state-specific execution.
- Handler registration, dispatch tables, transition maps and a centralized state transition controller are prohibited.
- Each scheduling opportunity allows bounded work and a prompt return.

## 4.1 Lifecycle state is not duplicated by flags

- The publicly readable state must accurately describe the machine's actual lifecycle. Lifecycle progression is represented by the state value alone.
- Duplicating lifecycle state through Boolean flags is prohibited. A state whose meaning depends on an additional Boolean (an `AWAIT_INFERENCE` whose meaning depends on an `inferenceInFlight_` flag, or an `AWAIT_TOOL` whose meaning depends on a `toolInFlight_` flag) is a defect, not a design.
- A Boolean flag substituting for a state transition (a `continueAfterToolResult_`-style flag) is prohibited. Transitions are expressed as state assignments inside the ordinary switch.
- A generic state performing numerous unrelated stages of execution is prohibited. Each state has one clearly defined responsibility, one completion condition and its outgoing transitions.
- Flags that collectively implement a second, implicit state machine are prohibited.
- Declaring a state that cannot be reached through normal operation is prohibited. Unreachable states are removed, and redundant lifecycle variables are eliminated.
- Genuinely orthogonal conditions — operator requests such as pause, stop and cancellation, configuration, and pending delivery dispositions — may remain independent of lifecycle state. These are not lifecycle progression and must not be confused with it.
- An observer examining the state-machine dashboard must be able to understand the machine's actual progression from the published state and its description, without reconstructing the lifecycle from a collection of Boolean flags.
- Each state's diagnostic description states its responsibility, what it waits for if anything, what completion means, and its possible outgoing transitions.

## 5. Public state access

- The current state is publicly readable through the common base interface.
- The common base provides a public method for changing the state, because external requests for reinitialization or shutdown are legitimate operations.
- A state machine may assign its own internal state variable directly; it is not required to call the public setter for its own transitions.
- The common base accounts for state-entry timing and safe state publication without imposing unnecessary complexity on individual implementations.
- External state changes concurrent with state execution must not lose transitions or introduce data races.
- The base provides infrastructure, not execution policy.

## 6. Instance independence

- Multiple instances of one implementation coexist.
- Each instance owns its identity, current state, runtime resources, timing information and operational responsibilities.
- Independent instances are never replaced by a centralized subsystem holding an array of instance states.

## 7. Registered collection

- A standard-library linked list (`std::list`) is used for the registered collection; no custom linked list.
- The list processor admits new instances, traverses in order, gives each unfinished instance an opportunity, and destroys finished instances.
- No ready-state eligibility calculations, dependency scheduling graphs, domain-specific timeout policies, priority queues, centralized resource arbitration, mandatory per-instance reentrancy guards, full collection copies per traversal, or hardware-specific execution topology.
- "Garbage collection" means ordinary retirement and destruction of finished C++ objects, not a tracing collector.

## 8. Diagnostic observation

- Diagnostic observation is not part of execution control.
- Diagnostic facilities consume safely published state and independent diagnostic records.
- The producer does not synchronously execute arbitrary consumers or depend on their responsiveness.
- A state machine must not need to know which consumers exist.
- No mandatory observer registration or synchronous callbacks are introduced merely to support dashboard observation.

## 9. Dependency policy

Approved: C++20, CMake, standard library containers/ownership/timing/concurrency, independent CTest, system SQLite, POSIX sockets for initial Linux networking.

Not required: GLib, unless a concrete need emerges.

Deferred to their own assignments: JSON codec and parser integration, sockets beyond the initial implementation, SQLite, bridge functionality, inference and reranker integration.

JSON remains a communication encoding, not the internal operational data model. Parser-specific types stay inside the codec. Known message structures are serialized directly with standard C++ facilities. A common, properly tested JSON string escaping mechanism is required. `nlohmann/json` is not the default alternative.

## 10. Boundary discipline

Do not reproduce the existing TypeScript execution authority: no procedural agentic call stack as state authority, no blocking scheduler or notification path, no UI-owned history, no synthetic continuation, no duplicate engine authority, no invented external outcomes.

Command execution restrictions in force for development agents remain in force: no `sleep`, no output redirection, no command chaining in a single managed invocation, and no circumvention through shell wrappers or artificial waiting. These restrictions do not prohibit an OS scheduler yielding or a native runtime using an appropriate timer mechanism.