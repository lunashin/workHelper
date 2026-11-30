// ShapeManager: app.js から既存の依存関係を受け取る。
// ローカルファイル起動を維持するため classic script として読み込む。
const createWhiteBoardShapeManager = (ShapeFactory, getGroupFactory, getDropPoint, scheduleAutosave, pushHistoryDebounced) => {
    // ========================================
    // ShapeManager
    // Canvasへの追加・描画管理
    // ========================================
    class ShapeManager {
      constructor(canvas){
        this.canvas = canvas;
      }

      /**
       * 図形追加
       */
      add(shape){
        this.canvas.add(shape);
        this.afterAdd(shape);
        return shape;
      }

      /**
       * ラベル付き図形追加
       */
      addShape(shape){
        const group = getGroupFactory().create([shape]);
        this.canvas.add(group);
        this.afterAdd(group);
        return group;
      }

      /**
       * テキスト追加
       */
      addText(text){
        const drop = getDropPoint();
        const tb = ShapeFactory.text(
          drop.x,
          drop.y,
          text
        );
        this.canvas.add(tb);
        this.afterAdd(tb);
        return tb;
      }

      /**
       * 共通後処理
       */
      afterAdd(obj){
        this.canvas.setActiveObject(obj);
        scheduleAutosave();
        pushHistoryDebounced();
        const render =
          this.canvas.requestRenderAll ||
          this.canvas.renderAll;
        render.call(this.canvas);
      }
    }
    return ShapeManager;
};
