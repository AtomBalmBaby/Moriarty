# Moriarty native engine — independently buildable C++ subproject.
#
# This build never requires the TypeScript extension build or VS Code. Native
# build artifacts stay inside this subproject's own build tree, disjoint from
# the extension's out/, .test-build/, moriarty/ and any VSIX path.
#
# Assignment 1 established the build foundation. Assignment 2 adds the common
# state machine infrastructure and the registered-instance list processor, plus
# focused native verification. There is deliberately still no database,
# communication, codec, bridge, inference or reranker code here; those belong to
# later assignments.

cmake_minimum_required(VERSION 3.16)

project(moriarty_engine
        LANGUAGES CXX
        VERSION 0.2.0)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# Out-of-source configuration is required so generated artifacts cannot land in
# the repository source tree.
if(CMAKE_SOURCE_DIR STREQUAL CMAKE_BINARY_DIR)
    message(FATAL_ERROR
        "The native engine must be configured out of source. "
        "Use: cmake -S engine -B engine/build")
endif()

if(MSVC)
    add_compile_options(/W4 /WX)
else()
    add_compile_options(-Wall -Wextra -Wpedantic -Werror)
    if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang|AppleClang")
        add_compile_options(-Wimplicit-fallthrough=3)
    endif()
endif()

enable_testing()

# Common infrastructure, shared by the development executable and the tests so
# verification exercises the production interfaces rather than a copy.
add_library(moriarty_engine_core
    src/state_machine.cpp
    src/state_machine_list.cpp)
target_include_directories(moriarty_engine_core PUBLIC include)

add_executable(moriarty-engine
    src/main.cpp
    src/demo_state_machines.cpp)
target_link_libraries(moriarty-engine PRIVATE moriarty_engine_core)

# Minimal executable smoke test: runs the built engine and requires a
# successful exit code. The engine path is supplied as a compile definition so
# the test exercises the actual artifact rather than a copy.
add_executable(engine_smoke_test tests/smoke_test.cpp)
target_include_directories(engine_smoke_test PRIVATE include)
target_compile_definitions(engine_smoke_test PRIVATE
    MORIARTY_ENGINE_PATH="$<TARGET_FILE:moriarty-engine>")

add_test(NAME engine_smoke COMMAND engine_smoke_test)

# Focused state machine verification. One executable, one named CTest per
# verification area, so each area has its own real exit code.
add_executable(state_machine_test tests/state_machine_test.cpp)
target_link_libraries(state_machine_test PRIVATE moriarty_engine_core)

set(STATE_MACHINE_CHECKS
    ordered-progression
    instance-independence
    waiting
    state-owned-transitions
    timing
    external-state-access
    concurrent-interaction
    dynamic-registration
    garbage-collection
    shutdown
    diagnostic-independence)

foreach(check IN LISTS STATE_MACHINE_CHECKS)
    add_test(NAME state_machine_${check}
             COMMAND state_machine_test ${check})
endforeach()