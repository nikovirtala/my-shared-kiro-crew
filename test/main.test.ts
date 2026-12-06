import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { expect, test } from "vitest";
import { SharedCrewStack } from "../src/main.ts";

test("the stack synthesizes", () => {
    const app = new App();
    const stack = new SharedCrewStack(app, "Test");
    expect(Template.fromStack(stack).toJSON()).toBeDefined();
});
