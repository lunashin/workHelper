// ShapeFactory: app.js から既存の依存関係を受け取る。
// ローカルファイル起動を維持するため classic script として読み込む。
const createWhiteBoardShapeFactory = (fabric) => {
    // ========================================
    // ShapeFactory
    // Fabricオブジェクト生成専用
    // ========================================
    class ShapeFactory {
      /**
       * 四角形
       */
      static rectangle(x, y, width = 150, height = 100){
        return new fabric.Rect({ 
          left:x, 
          top:y, 
          width:width, 
          height:height, 
          rx:8, 
          ry:8, 
          fill:'#60a5fa', 
          stroke:'#60a5fa', 
          ...ShapeFactory.defaultStyle(),
        });
      }

      /**
       * 円
       */
      static circle(x, y, radius = 60){
        return new fabric.Circle({ 
          left:x, 
          top:y, 
          radius:radius, 
          fill:'#22c55e', 
          stroke:'#22c55e', 
          ...ShapeFactory.defaultStyle(),
        });
      }

      /**
       * 菱形
       */
      static diamond(x, y, size = 140){
        return new fabric.Rect({
          left:x, 
          top:y, 
          width:size, 
          height:size,
          rx:8, 
          ry:8,
          fill:'#f59e0b', 
          stroke:'#f59e0b', 
          angle:45
        });
      }

      /**
       * テキスト
       */
      static text(x, y, text = "Text"){
        return new fabric.Textbox(
          text, 
          { 
            left: x, 
            top: y, 
            fontSize:18, 
            fill:'#0f172a', 
            textAlign:'left', 
            objectCaching:false 
          }
        );
      }

      /**
       * テキスト(図形内)
       */
      static textInnterRect(){
        return new fabric.Text(
          '', 
          { 
            top:0, 
            left:0, 
            fontSize:16, 
            fill:'#0f172a', 
            originX:'center', 
            originY:'center', 
            textAlign:'center', 
            objectCaching:false 
          }
        );
      }

      static defaultStyle() {
        return {
          strokeWidth:3,
          strokeUniform:true, 
        };
      }
    }
    return ShapeFactory;
};
