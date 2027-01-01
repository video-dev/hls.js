const omitCircularRefsReplacer = (
  replacer: ((this: any, key: string, value: any) => any) | undefined,
) => {
  // Track the chain of objects currently being serialized. Only a value
  // that is its own ancestor is circular. A value referenced from two
  // sibling properties is shared, not circular, and is kept both times.
  const ancestors: object[] = [];
  return function (this: any, key: string, value: any) {
    if (replacer) {
      value = replacer.call(this, key, value);
    }
    if (typeof value === 'object' && value !== null) {
      while (ancestors.length && ancestors[ancestors.length - 1] !== this) {
        ancestors.pop();
      }
      if (ancestors.indexOf(value) !== -1) {
        return;
      }
      ancestors.push(value);
    }
    return value;
  };
};

export const stringify = <T>(
  object: T,
  replacer?: (this: any, key: string, value: any) => any,
): string => JSON.stringify(object, omitCircularRefsReplacer(replacer));
