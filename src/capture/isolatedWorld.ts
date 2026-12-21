import type { CDPSession } from "playwright-core";

export interface IsolatedWorldSession {
  cdp: CDPSession;
  contextId: number;
  evaluateExpression: <T>(expression: string, awaitPromise?: boolean) => Promise<T>;
  createObjectFromFunction: <C>(fn: (cfg: C) => unknown, config: C) => Promise<string>;
  callMethod: <R>(objectId: string, methodName: string, args?: unknown[]) => Promise<R>;
  releaseObject: (objectId: string) => Promise<void>;
}

function formatCdpException(details: {
  text?: string;
  exception?: { description?: string; value?: unknown };
}): string {
  return (
    details.exception?.description ??
    (typeof details.exception?.value === "string" ? details.exception.value : undefined) ??
    details.text ??
    "Isolated world execution error"
  );
}

/**
 * Creates a pristine V8 isolated execution world for the active page's main frame,
 * protecting Axdrift probes and axe-core execution from hostile main-world prototype tampering.
 */
export async function createIsolatedWorld(cdp: CDPSession): Promise<IsolatedWorldSession> {
  const frameTree = (await cdp.send("Page.getFrameTree")) as {
    frameTree?: { frame?: { id?: string } };
  };
  const frameId = frameTree.frameTree?.frame?.id;
  if (!frameId) {
    throw new Error("Could not resolve main frame ID for isolated world creation.");
  }

  const { executionContextId } = (await cdp.send("Page.createIsolatedWorld", {
    frameId,
    worldName: "axdrift_isolated",
    grantUniveralAccess: false,
  })) as { executionContextId: number };

  const evaluateExpression = async <T>(
    expression: string,
    awaitPromise = true,
  ): Promise<T> => {
    const res = (await cdp.send("Runtime.evaluate", {
      contextId: executionContextId,
      expression,
      returnByValue: true,
      awaitPromise,
    })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string; value?: unknown } };
    };
    if (res.exceptionDetails) {
      throw new Error(formatCdpException(res.exceptionDetails));
    }
    return res.result?.value as T;
  };

  const createObjectFromFunction = async <C>(
    fn: (cfg: C) => unknown,
    config: C,
  ): Promise<string> => {
    const expression = `(${fn.toString()})(${JSON.stringify(config)})`;
    const res = (await cdp.send("Runtime.evaluate", {
      contextId: executionContextId,
      expression,
      returnByValue: false,
    })) as {
      result?: { objectId?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string; value?: unknown } };
    };
    if (res.exceptionDetails || !res.result?.objectId) {
      throw new Error(
        res.exceptionDetails
          ? formatCdpException(res.exceptionDetails)
          : "Failed to allocate isolated world probe object.",
      );
    }
    return res.result.objectId;
  };

  const callMethod = async <R>(
    objectId: string,
    methodName: string,
    args: unknown[] = [],
  ): Promise<R> => {
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(methodName)) {
      throw new Error(`Invalid probe method identifier: ${methodName}`);
    }
    const cdpArgs = args.map((v) => ({ value: v }));
    const res = (await cdp.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function(...callArgs) { return this[${JSON.stringify(methodName)}](...callArgs); }`,
      arguments: cdpArgs,
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result?: { value?: R };
      exceptionDetails?: { text?: string; exception?: { description?: string; value?: unknown } };
    };
    if (res.exceptionDetails) {
      throw new Error(formatCdpException(res.exceptionDetails));
    }
    return res.result?.value as R;
  };

  const releaseObject = async (objectId: string): Promise<void> => {
    await cdp.send("Runtime.releaseObject", { objectId }).catch(() => {});
  };

  return {
    cdp,
    contextId: executionContextId,
    evaluateExpression,
    createObjectFromFunction,
    callMethod,
    releaseObject,
  };
}
