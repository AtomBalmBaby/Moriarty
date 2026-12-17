#ifndef MORIARTY_ENGINE_CONFIGURATION_DEMO_H
#define MORIARTY_ENGINE_CONFIGURATION_DEMO_H

//
// The Assignment 3.1 configuration demonstration.
//
// It loads a valid engine configuration and a representative existing Moriarty
// provider configuration through the real production interfaces: the JSON
// boundary, configuration loading, provider interpretation, the configuration
// state machine and the readiness store. Readiness is observed through the
// existing diagnostic infrastructure.
//
// The configuration files it reads are sanitized fixtures. No inference endpoint
// is contacted, no credential is disclosed, and no operator configuration file is
// read or written. The loading code is the production implementation; the data is
// fixture data, and the output says so.
//

#include <string>

namespace moriarty::engine
{

// Configuration paths for the demonstration. Empty members fall back to the
// sanitized fixtures compiled into the build.
struct ConfigurationDemoPaths
{
    std::string engineConfiguration;
    std::string providerConfiguration;
};

// Run the configuration demonstration and return the process exit status.
int runConfigurationDemonstration(const ConfigurationDemoPaths& paths);

}

#endif // MORIARTY_ENGINE_CONFIGURATION_DEMO_H