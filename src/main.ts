import { App, Stack, type StackProps } from "aws-cdk-lib";
import type { Construct } from "constructs";

/**
 * The shared crew's stack. It is empty until the cdk-shared-kiro-crew-host construct is
 * released; the design is docs/design/my-shared-crew.md.
 */
export class SharedCrewStack extends Stack {
    constructor(scope: Construct, id: string, props: StackProps = {}) {
        super(scope, id, props);
    }
}

if (import.meta.main) {
    const app = new App();
    new SharedCrewStack(app, "MySharedKiroCrew");
    app.synth();
}
